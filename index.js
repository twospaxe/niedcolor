import express from 'express';
import fetch from 'node-fetch';
import sharp from 'sharp';
import fs from 'fs';
import http from 'http';
import { parse } from 'csv-parse/sync';
import cors from 'cors';

const app = express();
app.use(cors());
app.use(express.json());
const PORT = process.env.PORT || 3000;

// ------------------------------
// Config
// ------------------------------
const START_LAG_MS = 2000;   // where to start probing on boot (now - 2s)
const RETRY_MS = 100;        // how fast to re-probe a frame that isn't published yet
const SKIP_AFTER_MS = 3000;  // give up on a frame this far behind real time
const JUMP_AHEAD_MS = 10000; // if this far behind, jump back to near real time
const FETCH_TIMEOUT_MS = 3000;
const MAX_AGE_MS = 10000;    // data older than this is reported as stale

// ------------------------------
// Colour conversion 
// ------------------------------
function rgbToHsb(r, g, b) {
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let h = 0;
  if (delta !== 0) {
    if (max === r) h = (g - b) / delta;
    else if (max === g) h = 2 + (b - r) / delta;
    else h = 4 + (r - g) / delta;
    h /= 6;
    if (h < 0) h += 1;
  }
  return [h, max === 0 ? 0 : delta / max, max / 255];
}

// Position (about 0..1) on the scale, or null if the pixel carries no reading.
function colorToPosition(r, g, b) {
  const [h, s, v] = rgbToHsb(r, g, b);
  if (v <= 0.1 || s <= 0.75) return null;

  let y;
  if (h > 0.1476) {
    y = 280.31 * h ** 6 - 916.05 * h ** 5 + 1142.6 * h ** 4
      - 709.95 * h ** 3 + 234.65 * h ** 2 - 40.27 * h + 3.2217;
  } else if (h > 0.001) {
    y = 120.87 * h ** 4 - 40.129 * h ** 3 + 5.8593 * h ** 2
      - 2.4588 * h + 0.90571;
  } else {
    y = -0.005171 * v ** 2 - 0.3282 * v + 1.2236;
  }
  return Math.max(0, y);
}


const toIntensity = p => Math.trunc(Math.round((10 * p - 3) * 100) / 10) / 10;

const toPga = p => Number(Math.min(10 ** (5 * p - 2), 980).toPrecision(3));

// JMA shindo label for an intensity value
function toShindo(i) {
  const levels = [
    [6.5, '7'], [6.0, '6+'], [5.5, '6-'], [5.0, '5+'], [4.5, '5-'],
    [3.5, '4'], [2.5, '3'], [1.5, '2'], [0.5, '1']
  ];
  return levels.find(([min]) => i >= min)?.[1] ?? '0';
}

// ------------------------------
// Load stations once at startup
// ------------------------------
const stationRecords = parse(fs.readFileSync('./stationseng1.csv', 'utf-8'), {
  skip_empty_lines: true,
  columns: ['A','B','C','D','E','F','G','H','I','J','K','L','M','N','O','P']
});

// Public station info (no pixel coordinates exposed)
const stationDatabase = stationRecords
  .map(row => {
    const lon = parseFloat(row['J']);
    const lat = parseFloat(row['K']);
    if (isNaN(lat) || isNaN(lon)) return null;

    return {
      code: row['A'],
      name: row['F'],
      subprefectureCode: (row['H'] || '').trim(), // column H
      prefectureCode: (row['I'] || '').trim(),    // column I
      lat,
      lon
    };
  })
  .filter(Boolean);

const stationByCode = new Map(stationDatabase.map(s => [s.code, s]));

// Pixel sample points, computed once (used only for reading colors from images)
const samplePoints = stationRecords
  .map(row => {
    const x = Math.round(parseFloat(row['L']) + parseFloat(row['N'] || 0));
    const y = Math.round(parseFloat(row['M']) + parseFloat(row['O'] || 0));
    if (isNaN(x) || isNaN(y)) return null;
    return { code: row['A'], x, y };
  })
  .filter(Boolean);

// ------------------------------
// Helpers
// ------------------------------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const pad = n => String(n).padStart(2, '0');

function toJstString(date) {
  if (!date) return null;
  const jst = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().replace('T', ' ').replace('Z', ' JST');
}

// kind: 'jma_s' | 'acmap_s'. Uses UTC getters so it works in any server timezone.
function buildUrl(kind, tsMs) {
  const d = new Date(tsMs + 9 * 60 * 60 * 1000); // shift to JST
  const ymd = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const hms = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `http://www.kmoni.bosai.go.jp/data/map_img/RealTimeImg/${kind}/${ymd}/${ymd}${hms}.${kind}.gif`;
}

const isFresh = date => date && Date.now() - date.getTime() <= MAX_AGE_MS;

// Station row layout shared by /stations and /max-intensity
const toStationRow = (station, r, g, b) => [
  station.code,
  station.name,
  station.lat,
  station.lon,
  station.subprefectureCode,
  station.prefectureCode,
  r,
  g,
  b
];

// rows: [code, r, g, b]. Returns the strongest known station, or null.
function findMax(rows, convert) {
  let max = null;
  for (const [code, r, g, b] of rows) {
    const station = stationByCode.get(code);
    const p = station ? colorToPosition(r, g, b) : null;
    if (p !== null && (!max || p > max.p)) max = { p, station, r, g, b };
  }
  if (!max) return null;
  return {
    value: convert(max.p),
    station: toStationRow(max.station, max.r, max.g, max.b)
  };
}

// ------------------------------
// Fast frame poller
// ------------------------------
const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });

function startPoller(kind, onFrame) {
  let nextTs = null;

  (async function run() {
    while (true) {
      const nowSec = Math.floor(Date.now() / 1000) * 1000;

      if (nextTs === null || nowSec - nextTs > JUMP_AHEAD_MS) {
        nextTs = nowSec - START_LAG_MS;
      }

      // Never ask for a second that hasn't happened yet
      if (nextTs > nowSec) {
        await sleep(Math.max(0, nextTs - Date.now()));
        continue;
      }

      try {
        const res = await fetch(buildUrl(kind, nextTs), {
          agent,
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });

        if (res.ok) {
          const buf = Buffer.from(await res.arrayBuffer());
          const ts = nextTs;
          nextTs += 1000;
          await onFrame(buf, ts);
          continue; // no sleep: immediately ask for the next second
        }

        // Not published yet. If it has been missing too long, skip it.
        if (nowSec - nextTs > SKIP_AFTER_MS) {
          console.warn(`⚠️ ${kind}: skipping missing frame ${buildUrl(kind, nextTs)} (${res.status})`);
          nextTs += 1000;
          continue;
        }
      } catch (err) {
        console.error(`❌ ${kind} fetch error:`, err.message);
      }

      await sleep(RETRY_MS);
    }
  })();
}

// ------------------------------
// Cache storage
// ------------------------------
let latestStations = [];
let changedStations = [];
const previousColors = new Map();
let latestFrame = null;      // raw GIF buffer
let latestImagePng = null;   // lazily encoded PNG
let latestImageTs = 0;
let lastUpdate = null;
let lastImageUrl = null;
let updateVersion = 0;

let latestAcStations = [];
let latestAcFrame = null;
let latestAcImagePng = null;
let latestAcImageTs = 0;
let lastAcUpdate = null;
let lastAcImageUrl = null;

// ------------------------------
// Long polling: /live requests wait here for the next frame
// ------------------------------
const LIVE_HOLD_MS = 10000; // answer anyway after this long
const AC_GRACE_MS = 100;    // how long a jma frame waits for its acmap frame
const waiters = new Set();
let releaseTimer = null;
let previousImageTs = 0;    // the frame that changedStations is compared against

function releaseWaiters() {
  clearTimeout(releaseTimer);
  releaseTimer = null;
  for (const send of [...waiters]) send();
}

// ------------------------------
// Shared station reader
// ------------------------------
async function extractStationColors(buffer) {
  const { data, info } = await sharp(buffer)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;

  const out = [];
  for (const { code, x, y } of samplePoints) {
    if (x < 0 || x >= width || y < 0 || y >= height) continue;

    const idx = (y * width + x) * 3;
    // Pure black is reported as [code, 0, 0, 0] so stations that go
    // offline still register as a change instead of keeping a stale color.
    out.push([code, data[idx], data[idx + 1], data[idx + 2]]);
  }
  return out;
}

// ------------------------------
// Frame handlers
// ------------------------------
async function updateJmaCache(gifBuffer, frameTs) {
  const stations = await extractStationColors(gifBuffer);
  const changed = [];

  for (const station of stations) {
    const [code, r, g, b] = station;
    const old = previousColors.get(code);
    if (!old || old.r !== r || old.g !== g || old.b !== b) {
      previousColors.set(code, { r, g, b });
      changed.push(station);
    }
  }

  latestStations = stations;
  changedStations = changed;
  latestFrame = gifBuffer;
  latestImagePng = null; // re-encode lazily on request
  previousImageTs = latestImageTs;
  latestImageTs = frameTs;
  lastImageUrl = buildUrl('jma_s', frameTs);
  lastUpdate = new Date();
  if (changed.length > 0) updateVersion++;

  clearTimeout(releaseTimer);
  if (latestAcImageTs >= frameTs) releaseWaiters();
  else releaseTimer = setTimeout(releaseWaiters, AC_GRACE_MS);

  console.log(`✅ jma_s ${toJstString(new Date(frameTs))} (${changed.length} changed)`);
}

async function updateAcMapCache(gifBuffer, frameTs) {
  latestAcStations = await extractStationColors(gifBuffer);
  latestAcFrame = gifBuffer;
  latestAcImagePng = null;
  latestAcImageTs = frameTs;
  lastAcImageUrl = buildUrl('acmap_s', frameTs);
  lastAcUpdate = new Date();
  if (releaseTimer && frameTs >= latestImageTs) releaseWaiters();

  console.log(`✅ acmap_s ${toJstString(new Date(frameTs))}`);
}

// ------------------------------
// Start polling
// ------------------------------
startPoller('jma_s', updateJmaCache);
startPoller('acmap_s', updateAcMapCache);

// ------------------------------
// Routes
// ------------------------------
app.get('/stations-color', (req, res) => {
  if (!lastUpdate) {
    return res.status(503).json({ error: 'Cache not ready yet' });
  }
  if (!isFresh(lastUpdate)) {
    return res.status(503).json({ error: 'Data is stale' });
  }
  res.json({
    version: updateVersion,
    stations: changedStations
  });
});

app.get('/acmap-color', (req, res) => {
  if (!latestAcStations.length) {
    return res.status(503).json({ error: 'AC cache not ready yet' });
  }
  if (!isFresh(lastAcUpdate)) {
    return res.status(503).json({ error: 'AC data is stale' });
  }
  res.json(latestAcStations);
});

// Maximum intensity and PGA, each with its station.
// processedAtMs and serverTimeMs are Unix milliseconds on the server clock,
// so clients can time their next request without trusting their own clock.
app.get('/max-intensity', (req, res) => {
  if (!latestStations.length || !isFresh(lastUpdate)) {
    return res.status(503).json({ error: 'Data not ready or stale' });
  }

  const intensity = findMax(latestStations, toIntensity);
  const pga = isFresh(lastAcUpdate) ? findMax(latestAcStations, toPga) : null;

  res.set('Cache-Control', 'no-store');
  res.json({
    serverTimeMs: Date.now(),
    intensity: intensity && {
      ...intensity,
      shindo: toShindo(intensity.value),
      frameJst: toJstString(new Date(latestImageTs)),
      processedAtMs: lastUpdate.getTime()
    },
    pga: pga && {
      ...pga,
      frameJst: toJstString(new Date(latestAcImageTs)),
      processedAtMs: lastAcUpdate.getTime()
    }
  });
});

// One request per frame: ?since=<last frame received, ms>
// Sends only the changed stations if the client has the previous frame, otherwise all of them.
app.get('/live', (req, res) => {
  const since = Number(req.query.since) || 0;
  let timer = null;

  const send = () => {
    clearTimeout(timer);
    waiters.delete(send);
    res.set('Cache-Control', 'no-store');
    if (!isFresh(lastUpdate)) {
      return res.status(503).json({ error: 'Data not ready or stale' });
    }
    res.json({
      frame: latestImageTs,
      stations: since === previousImageTs ? changedStations : latestStations,
      pga: isFresh(lastAcUpdate) ? findMax(latestAcStations, toPga) : null
    });
  };

  if (latestImageTs && since !== latestImageTs) return send();

  waiters.add(send);
  timer = setTimeout(send, LIVE_HOLD_MS);
  res.on('close', () => {
    clearTimeout(timer);
    waiters.delete(send);
  });
});

// Response rows: [code, name, lat, lon, subprefectureCode, prefectureCode, r, g, b]
app.get('/stations', (req, res) => {
  if (!latestStations.length) {
    return res.status(503).json({ error: 'Cache not ready yet' });
  }

  const colorMap = new Map(latestStations.map(s => [s[0], s]));

  const stations = stationDatabase.map(station => {
    const color = colorMap.get(station.code);
    return toStationRow(
      station,
      color ? color[1] : 0,
      color ? color[2] : 0,
      color ? color[3] : 0
    );
  });

  res.json({ version: updateVersion, stations });
});

app.get('/marked-stations', async (req, res) => {
  if (!latestFrame) {
    return res.status(503).send('Cache not ready yet');
  }
  try {
    if (!latestImagePng) {
      const frame = latestFrame;
      const png = await sharp(frame).removeAlpha().png().toBuffer();
      if (frame === latestFrame) latestImagePng = png;
      return res.type('png').send(png);
    }
    res.type('png').send(latestImagePng);
  } catch (err) {
    res.status(500).send('Image encoding failed');
  }
});

app.get('/marked-acmap', async (req, res) => {
  if (!latestAcFrame) {
    return res.status(503).send('AC cache not ready yet');
  }
  try {
    if (!latestAcImagePng) {
      const frame = latestAcFrame;
      const png = await sharp(frame).removeAlpha().png().toBuffer();
      if (frame === latestAcFrame) latestAcImagePng = png;
      return res.type('png').send(png);
    }
    res.type('png').send(latestAcImagePng);
  } catch (err) {
    res.status(500).send('Image encoding failed');
  }
});

app.get('/status', (req, res) => {
  res.json({
    jma: {
      fresh: !!isFresh(lastUpdate),
      lastUpdateUtc: lastUpdate ? lastUpdate.toISOString() : null,
      lastUpdateJst: toJstString(lastUpdate),
      lastFrameJst: latestImageTs ? toJstString(new Date(latestImageTs)) : null,
      lastImageUrl,
      stationsCached: latestStations.length,
      version: updateVersion
    },
    acmap: {
      fresh: !!isFresh(lastAcUpdate),
      lastUpdateUtc: lastAcUpdate ? lastAcUpdate.toISOString() : null,
      lastUpdateJst: toJstString(lastAcUpdate),
      lastFrameJst: latestAcImageTs ? toJstString(new Date(latestAcImageTs)) : null,
      lastImageUrl: lastAcImageUrl,
      stationsCached: latestAcStations.length
    }
  });
});

// ------------------------------
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});
