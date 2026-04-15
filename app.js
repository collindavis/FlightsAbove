/* ============================================================
   FlightsAbove — app.js
   Tracks live aircraft above a given location using:
   - ADS-B LOL API  (free, no key) for aircraft positions
   - OpenSky Network (free, no key) for route lookups
   - Nominatim       (free, no key) for geocoding
   - RainViewer      (free, no key) for weather radar tiles
   ============================================================ */

const RADIUS_NM        = 50;    // nautical miles
const UPDATE_MS        = 5000;  // aircraft position refresh
const RADAR_UPDATE_MS  = 60000; // radar tile refresh

/* ============================================================
   AIRLINE ICAO PREFIX → FRIENDLY NAME
   ============================================================ */
const AIRLINES = {
  // North America
  AAL: 'American Airlines',   UAL: 'United Airlines',
  DAL: 'Delta Air Lines',     SWA: 'Southwest Airlines',
  ASA: 'Alaska Airlines',     JBU: 'JetBlue',
  SKW: 'SkyWest Airlines',    FFT: 'Frontier Airlines',
  NKS: 'Spirit Airlines',     HAL: 'Hawaiian Airlines',
  ENY: 'Envoy Air',           PDT: 'Piedmont Airlines',
  RPA: 'Republic Airways',    SIL: 'Silver Airways',
  MXY: 'Breeze Airways',      SUN: 'Sun Country',
  ACA: 'Air Canada',          WJA: 'WestJet',
  AMX: 'Aeromexico',          VOI: 'Volaris',
  VIV: 'VivaAerobus',
  // Europe
  BAW: 'British Airways',     DLH: 'Lufthansa',
  AFR: 'Air France',          KLM: 'KLM',
  IBE: 'Iberia',              VLG: 'Vueling',
  THY: 'Turkish Airlines',    AZA: 'ITA Airways',
  RYR: 'Ryanair',             EZY: 'easyJet',
  WZZ: 'Wizz Air',            SAS: 'Scandinavian Airlines',
  FIN: 'Finnair',             NOZ: 'Norwegian Air',
  EIN: 'Aer Lingus',          LOT: 'LOT Polish Airlines',
  TAP: 'TAP Air Portugal',    AUA: 'Austrian Airlines',
  SWR: 'SWISS',               EWG: 'Eurowings',
  AEE: 'Aegean Airlines',     BEL: 'Brussels Airlines',
  TRA: 'Transavia',           TVF: 'Transavia France',
  // Middle East & Africa
  UAE: 'Emirates',            QTR: 'Qatar Airways',
  ETD: 'Etihad Airways',      SVA: 'Saudia',
  FDB: 'flydubai',            ABY: 'Air Arabia',
  ETH: 'Ethiopian Airlines',  KQA: 'Kenya Airways',
  SAA: 'South African Airways', RJA: 'Royal Jordanian',
  MEA: 'Middle East Airlines', OMA: 'Oman Air',
  GFA: 'Gulf Air',
  // Asia Pacific
  SIA: 'Singapore Airlines',  CPA: 'Cathay Pacific',
  ANA: 'All Nippon Airways',  JAL: 'Japan Airlines',
  KAL: 'Korean Air',          AAR: 'Asiana Airlines',
  CCA: 'Air China',           CSN: 'China Southern',
  CES: 'China Eastern',       MAS: 'Malaysia Airlines',
  THA: 'Thai Airways',        QFA: 'Qantas',
  VOZ: 'Virgin Australia',    JST: 'Jetstar',
  AIQ: 'AirAsia',             GAR: 'Garuda Indonesia',
  AIC: 'Air India',           IGO: 'IndiGo',
  VTI: 'Vietjet Air',         HVN: 'Vietnam Airlines',
  // Latin America
  LAN: 'LATAM Airlines',      TAM: 'LATAM Brasil',
  GLO: 'Gol Airlines',        AZU: 'Azul',
  AVA: 'Avianca',             LLC: 'Sky Airline',
  // Cargo & Charter
  FDX: 'FedEx',               UPS: 'UPS Airlines',
  ABX: 'ABX Air',             GTI: 'Atlas Air',
};

/* ============================================================
   STATE
   ============================================================ */
let map          = null;
let radarLayer   = null;
let radarEnabled = true;
let currentLat   = null;
let currentLon   = null;
let coverageCircle = null;

// hex → { marker, data, lastRouteKey }
const aircraftMarkers = {};
// callsign → null (pending) | { origin, destination }
const routeCache = {};

let updateTimer = null;
let radarTimer  = null;

/* ============================================================
   MAP
   ============================================================ */
function initMap() {
  map = L.map('map', {
    center: [39.5, -98.35],
    zoom: 5,
    zoomControl: false,
    attributionControl: true,
  });

  L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
    subdomains: 'abcd',
    maxZoom: 19,
  }).addTo(map);

  L.control.zoom({ position: 'bottomleft' }).addTo(map);

  // iOS Safari adjusts viewport height after initial paint (browser chrome
  // show/hide). Without invalidateSize() Leaflet keeps its 0-height snapshot
  // and renders nothing. Two calls: one early, one after layout settles.
  setTimeout(() => map.invalidateSize(), 100);
  setTimeout(() => map.invalidateSize(), 500);
  window.addEventListener('resize', () => map.invalidateSize());
}

/* ============================================================
   WEATHER RADAR
   ============================================================ */
async function loadRadar() {
  try {
    const res  = await fetch('https://api.rainviewer.com/public/weather-maps.json');
    const data = await res.json();

    const frames = data.radar && data.radar.past;
    if (!frames || frames.length === 0) return;

    const latest = frames[frames.length - 1];
    const url = `https://tilecache.rainviewer.com${latest.path}/512/{z}/{x}/{y}/2/1_1.png`;

    if (radarLayer) map.removeLayer(radarLayer);

    radarLayer = L.tileLayer(url, {
      opacity: 0.45,
      zIndex: 200,
      attribution: 'Weather: <a href="https://rainviewer.com">RainViewer</a>',
    });

    if (radarEnabled) radarLayer.addTo(map);
  } catch (err) {
    console.warn('[Radar] fetch failed:', err);
  }
}

function toggleRadar() {
  radarEnabled = !radarEnabled;

  if (radarEnabled && radarLayer) {
    radarLayer.addTo(map);
  } else if (!radarEnabled && radarLayer) {
    map.removeLayer(radarLayer);
  }

  document.getElementById('radar-toggle').classList.toggle('active', radarEnabled);
}

/* ============================================================
   GEOCODING (Nominatim)
   ============================================================ */
async function geocode(query) {
  const trimmed = query.trim();

  // Detect airport codes: 3-4 uppercase letters (IATA or ICAO)
  let search = trimmed;
  if (/^[A-Z]{3,4}$/.test(trimmed)) search = trimmed + ' airport';

  const url = `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(search)}&limit=1`;
  const res  = await fetch(url, {
    headers: { 'Accept-Language': 'en', 'User-Agent': 'FlightsAbove/1.0 (github.com/collindavis/flightsabove)' },
  });

  if (!res.ok) throw new Error('Geocoding service unavailable');

  const results = await res.json();
  if (results.length === 0) throw new Error(`Location not found: "${trimmed}"`);

  return {
    lat:  parseFloat(results[0].lat),
    lon:  parseFloat(results[0].lon),
    name: results[0].display_name.split(',')[0].trim(),
  };
}

/* ============================================================
   LOCATION SETUP
   ============================================================ */
function setLocation(lat, lon, label) {
  currentLat = lat;
  currentLon = lon;

  map.flyTo([lat, lon], 9, { duration: 1.5, easeLinearity: 0.5 });

  if (coverageCircle) map.removeLayer(coverageCircle);
  coverageCircle = L.circle([lat, lon], {
    radius: RADIUS_NM * 1852,
    className: 'coverage-circle',
    weight: 1.5,
  }).addTo(map);

  setStatus(`Tracking above: ${label}`);
  document.getElementById('flight-count').textContent = '…';

  clearInterval(updateTimer);
  fetchFlights();
  updateTimer = setInterval(fetchFlights, UPDATE_MS);
}

/* ============================================================
   FLIGHT FETCH
   ============================================================ */
async function fetchFlights() {
  if (currentLat === null) return;

  try {
    const url = `https://api.adsb.lol/v2/lat/${currentLat}/lon/${currentLon}/dist/${RADIUS_NM}`;
    const res  = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data     = await res.json();
    const aircraft = (data.ac || []).filter(ac => ac.lat != null && ac.lon != null);

    document.getElementById('flight-count').textContent = aircraft.length;
    updateMarkers(aircraft);
  } catch (err) {
    console.warn('[Flights] fetch failed:', err);
  }
}

/* ============================================================
   ROUTE FETCH (OpenSky — cached, async, non-blocking)
   ============================================================ */
async function fetchRoute(callsign) {
  try {
    const res = await fetch(
      `https://opensky-network.org/api/routes?callsign=${encodeURIComponent(callsign)}`
    );

    if (!res.ok) {
      routeCache[callsign] = { origin: null, destination: null };
      return;
    }

    const data = await res.json();

    if (data.route && data.route.length >= 2) {
      routeCache[callsign] = {
        origin:      iataCode(data.route[0]),
        destination: iataCode(data.route[data.route.length - 1]),
      };
      refreshLabelsForCallsign(callsign);
    } else {
      routeCache[callsign] = { origin: null, destination: null };
    }
  } catch {
    routeCache[callsign] = { origin: null, destination: null };
  }
}

// Convert ICAO airport code to display form (KLAX → LAX, EGLL → LHR-ish, etc.)
function iataCode(icao) {
  if (!icao) return null;
  // Strip leading K for US airports; otherwise keep as-is (3-4 chars)
  if (icao.length === 4 && icao[0] === 'K') return icao.slice(1);
  return icao;
}

/* ============================================================
   MARKER CREATION
   ============================================================ */
function getAirlineName(callsign) {
  if (!callsign) return null;
  const prefix = callsign.substring(0, 3).toUpperCase();
  return AIRLINES[prefix] || null;
}

function buildMarkerIcon(ac) {
  const heading  = ac.track ?? 0;
  const onGround = ac.on_ground || ac.alt_baro === 'ground';
  const callsign = (ac.flight || '').trim();
  const airline  = getAirlineName(callsign);

  const route    = routeCache[callsign];
  let routeStr   = '— → —';
  if (route && route.origin && route.destination) {
    routeStr = `${route.origin} → ${route.destination}`;
  }

  const color     = onGround ? '#aaaaaa' : '#00d4ff';
  const iconClass = onGround ? 'ac-icon ground' : 'ac-icon';

  // Airplane SVG pointing "up" (north = 0°), rotated by heading
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"
         fill="${color}" width="26" height="26">
      <path d="M21 16v-2l-8-5V3.5c0-.83-.67-1.5-1.5-1.5S10
               2.67 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1
               3.5 1v-1.5L13 19v-5.5l8 2.5z"/>
    </svg>`;

  const html = `
    <div class="ac-marker">
      <div class="${iconClass}" style="transform:rotate(${heading}deg);">${svg}</div>
      <div class="ac-label">
        <div class="ac-callsign">${callsign || ac.hex.toUpperCase()}</div>
        ${airline  ? `<div class="ac-airline">${airline}</div>` : ''}
        <div class="ac-route">${routeStr}</div>
      </div>
    </div>`;

  return L.divIcon({
    className: '',
    html,
    iconSize:   [28, 28],
    iconAnchor: [14, 14],
  });
}

/* ============================================================
   MARKER UPDATE
   ============================================================ */
function updateMarkers(aircraft) {
  const seen = new Set();

  for (const ac of aircraft) {
    const id       = ac.hex;
    const callsign = (ac.flight || '').trim();
    seen.add(id);

    // Kick off async route fetch (once per callsign)
    if (callsign && !(callsign in routeCache)) {
      routeCache[callsign] = null; // mark pending
      fetchRoute(callsign);
    }

    if (aircraftMarkers[id]) {
      const entry        = aircraftMarkers[id];
      const routeKey     = JSON.stringify(routeCache[callsign]);
      const headingDelta = Math.abs((ac.track ?? 0) - (entry.data.track ?? 0));

      entry.marker.setLatLng([ac.lat, ac.lon]);

      if (headingDelta > 2 || routeKey !== entry.lastRouteKey) {
        entry.marker.setIcon(buildMarkerIcon(ac));
        entry.lastRouteKey = routeKey;
      }

      entry.data = ac;
    } else {
      const marker = L.marker([ac.lat, ac.lon], {
        icon: buildMarkerIcon(ac),
        zIndexOffset: 500,
      }).addTo(map);

      marker.on('click', () => openPopup(ac));

      aircraftMarkers[id] = {
        marker,
        data: ac,
        lastRouteKey: JSON.stringify(routeCache[callsign]),
      };
    }
  }

  // Remove departed aircraft
  for (const id of Object.keys(aircraftMarkers)) {
    if (!seen.has(id)) {
      map.removeLayer(aircraftMarkers[id].marker);
      delete aircraftMarkers[id];
    }
  }
}

// Refresh labels when route data arrives
function refreshLabelsForCallsign(callsign) {
  for (const id of Object.keys(aircraftMarkers)) {
    const entry = aircraftMarkers[id];
    if ((entry.data.flight || '').trim() === callsign) {
      const routeKey = JSON.stringify(routeCache[callsign]);
      entry.marker.setIcon(buildMarkerIcon(entry.data));
      entry.lastRouteKey = routeKey;
    }
  }
}

/* ============================================================
   POPUP
   ============================================================ */
function openPopup(ac) {
  const callsign = (ac.flight || '').trim();
  const airline  = getAirlineName(callsign) || '—';
  const route    = routeCache[callsign] || {};

  const origin  = route.origin      || '—';
  const dest    = route.destination || '—';
  const alt     = ac.alt_baro === 'ground'
    ? 'On Ground'
    : ac.alt_baro != null
      ? `${Number(ac.alt_baro).toLocaleString()} ft`
      : '—';
  const speed   = ac.gs   != null ? `${Math.round(ac.gs)} kts`   : '—';
  const vrate   = ac.baro_rate != null
    ? (ac.baro_rate > 0 ? `+${ac.baro_rate}` : `${ac.baro_rate}`) + ' fpm'
    : '—';
  const type    = ac.t        || '—';
  const reg     = ac.r        || '—';
  const squawk  = ac.squawk   || '—';

  const content = `
    <div class="popup-inner">
      <div class="popup-header">
        <span class="popup-callsign">${callsign || ac.hex.toUpperCase()}</span>
        <span class="popup-airline">${airline}</span>
      </div>
      <div class="popup-route">${origin} &rarr; ${dest}</div>
      <div class="popup-grid">
        <div class="popup-item">
          <span class="popup-label">Altitude</span>
          <span class="popup-value">${alt}</span>
        </div>
        <div class="popup-item">
          <span class="popup-label">Speed</span>
          <span class="popup-value">${speed}</span>
        </div>
        <div class="popup-item">
          <span class="popup-label">Vert Rate</span>
          <span class="popup-value">${vrate}</span>
        </div>
        <div class="popup-item">
          <span class="popup-label">Type</span>
          <span class="popup-value">${type}</span>
        </div>
        <div class="popup-item">
          <span class="popup-label">Reg</span>
          <span class="popup-value">${reg}</span>
        </div>
        <div class="popup-item">
          <span class="popup-label">Squawk</span>
          <span class="popup-value">${squawk}</span>
        </div>
      </div>
    </div>`;

  L.popup({
    className: 'flight-popup',
    closeButton: true,
    maxWidth: 300,
    autoPan: true,
    autoPanPaddingTopLeft: L.point(16, 80),  // clear the search bar
    autoPanPaddingBottomRight: L.point(16, 60),
  })
    .setLatLng([ac.lat, ac.lon])
    .setContent(content)
    .openOn(map);
}

/* ============================================================
   UI HELPERS
   ============================================================ */
function setStatus(msg, type = '') {
  const el = document.getElementById('search-status');
  el.textContent = msg;
  el.className = type;
}

/* ============================================================
   SEARCH HANDLER
   ============================================================ */
async function handleSearch() {
  const query = document.getElementById('search-input').value.trim();
  if (!query) return;

  const btn = document.getElementById('search-btn');
  btn.disabled = true;
  setStatus('Searching…', 'locating');

  try {
    const result = await geocode(query);
    setStatus('');
    setLocation(result.lat, result.lon, result.name);
  } catch (err) {
    setStatus(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
}

function handleLocate() {
  if (!navigator.geolocation) {
    setStatus('Geolocation not supported by this browser.', 'error');
    return;
  }

  setStatus('Getting your location…', 'locating');

  navigator.geolocation.getCurrentPosition(
    pos => {
      setStatus('');
      document.getElementById('search-input').value = 'My Location';
      setLocation(pos.coords.latitude, pos.coords.longitude, 'Your Location');
    },
    () => setStatus('Location access denied.', 'error'),
    { timeout: 8000 }
  );
}

/* ============================================================
   BOOT
   ============================================================ */
document.addEventListener('DOMContentLoaded', () => {
  initMap();
  loadRadar();
  radarTimer = setInterval(loadRadar, RADAR_UPDATE_MS);

  document.getElementById('search-btn').addEventListener('click', handleSearch);
  document.getElementById('radar-toggle').addEventListener('click', toggleRadar);
  document.getElementById('locate-btn').addEventListener('click', handleLocate);

  document.getElementById('search-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') handleSearch();
  });
});
