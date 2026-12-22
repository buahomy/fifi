"""
Ignis OS: ICS-204 Form Extractor web app.

Visitors either bring their own Gemini API key (sent per request in the
X-Gemini-Key header, never stored) or, if they were given the private access
code, use the owner's key stored on the server (GOOGLE_API_KEY / GEMINI_API_KEY).

If ACCESS_CODE is set, the server key is used only for requests carrying a
matching X-Access-Code header. If ACCESS_CODE is not set, the server key is an
open fallback, which is handy locally but must not be used on a public site.
"""

import csv
import hashlib
import hmac
import io
import json
import math
import os
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from flask import Flask, Request, jsonify, request, send_from_directory
from google import genai
from google.genai import errors as genai_errors
from google.genai import types as genai_types

from ics204_extractor import (API_VERSION, COLUMNS, OWNER_MODEL, OWNER_THINKING, PRICING,
                              PRICING_SOURCE, PUBLIC_MODEL, PUBLIC_THINKING, current_rates,
                              extract_form, flatten)

ROOT = Path(__file__).parent
PUBLIC = ROOT / "public"

MIME_TYPES = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
    ".webp": "image/webp", ".pdf": "application/pdf",
}
MAX_UPLOAD_MB = 4  # stays under serverless request limits; the page shrinks photos first
GEMINI_TIMEOUT_MS = 240_000  # give up before the host's 300 s limit so we can return a clear error


def load_env_file():
    env_path = ROOT / ".env"
    if not env_path.exists():
        return
    for line in env_path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, _, value = line.partition("=")
            os.environ.setdefault(key.strip(), value.strip().strip("\"'"))


load_env_file()

class InMemoryRequest(Request):
    """Keep uploaded forms in memory only.

    By default Werkzeug spools uploads over 500 KB to a temporary file on disk. Forms may
    be confidential, so they live only in RAM for the length of the request (max 4 MB).
    """

    def _get_file_stream(self, total_content_length, content_type, filename=None, content_length=None):
        return io.BytesIO()


app = Flask(__name__, static_folder=None)
app.request_class = InMemoryRequest
app.config["MAX_CONTENT_LENGTH"] = MAX_UPLOAD_MB * 1024 * 1024


def server_key():
    return os.environ.get("GOOGLE_API_KEY") or os.environ.get("GEMINI_API_KEY")


def access_code():
    return os.environ.get("ACCESS_CODE", "").strip()


def code_matches(supplied: str) -> bool:
    expected = access_code()
    return bool(expected) and hmac.compare_digest(supplied.encode(), expected.encode())


def resolve_key():
    """Return (api_key, uses_owner_key, error_message).

    The visitor's own key wins; otherwise the owner's server key, if the access code allows it.
    """
    own = request.headers.get("X-Gemini-Key", "").strip()
    if own:
        return own, False, None
    if not server_key():
        return None, False, "Add your Gemini API key first."
    if access_code() and not code_matches(request.headers.get("X-Access-Code", "").strip()):
        return None, False, "Add your Gemini API key, or open your private access link again."
    return server_key(), True, None


@app.get("/")
def index():
    return send_from_directory(PUBLIC, "index.html")


@app.get("/extract")
def extract_page():
    return send_from_directory(PUBLIC, "extract.html")


@app.get("/air")
@app.get("/today")
def air_page():
    return send_from_directory(PUBLIC, "air.html")


# Home-screen install files (Vercel serves public/ directly; this covers local runs).
@app.get("/<any('manifest.webmanifest', 'sw.js', 'ops-extras.js', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png','favicon.svg','favicon-32.png'):name>")
def app_files(name):
    mime = {"webmanifest": "application/manifest+json", "js": "text/javascript"}.get(name.rsplit(".", 1)[-1])
    return send_from_directory(PUBLIC, name, mimetype=mime)


@app.get("/ops")
def ops_page():
    return send_from_directory(PUBLIC, "ops.html")


# NASA FIRMS satellite hotspots: VIIRS on NOAA-20 and NOAA-21, trailing 24 h, for the lower 48 +
# Hawaii, Alaska and Canada. These public keyless CSVs don't allow browser cross-origin requests, so
# the server relays them in compact form. (Suomi NPP is left out: NASA stopped delivering it on 2026-11-02.)
FIRMS_BASE = "https://firms.modaps.eosdis.nasa.gov/data/active_fire"
FIRMS_REGIONS = {"USA_contiguous_and_Hawaii": "Lower 48 + Hawaii", "Alaska": "Alaska", "Canada": "Canada"}
FIRMS_SATELLITES = {"NOAA-20": ("noaa-20-viirs-c2", "J1"), "NOAA-21": ("noaa-21-viirs-c2", "J2")}
FIRMS_SOURCES = [
    (sat, label, f"{FIRMS_BASE}/{folder}/csv/{prefix}_VIIRS_C2_{region}_24h.csv")
    for sat, (folder, prefix) in FIRMS_SATELLITES.items()
    for region, label in FIRMS_REGIONS.items()
]
HOTSPOT_TTL_S = 900
_hotspot_cache = {"at": 0.0, "body": None}

try:  # certifi ships with google-genai's HTTP stack; some Python installs lack system CA certs
    import certifi
    _SSL = ssl.create_default_context(cafile=certifi.where())
except ImportError:
    _SSL = ssl.create_default_context()


def _download(url, timeout=20):
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "fifi-ics204"})
        with urllib.request.urlopen(req, timeout=timeout, context=_SSL) as resp:
            return resp.read(32 * 1024 * 1024).decode("utf-8", "replace")
    except Exception:
        return None


def _fetch_hotspots():
    points, sources = [], []
    with ThreadPoolExecutor(max_workers=len(FIRMS_SOURCES)) as pool:   # six small files, fetched together
        texts = list(pool.map(_download, [url for _, _, url in FIRMS_SOURCES]))
    for (name, region, _), text in zip(FIRMS_SOURCES, texts):
        if text is None:
            sources.append({"name": name, "region": region, "ok": False})
            continue
        count = 0
        for row in csv.DictReader(io.StringIO(text)):
            try:
                points.append([
                    round(float(row["longitude"]), 4), round(float(row["latitude"]), 4),
                    round(float(row.get("frp") or 0), 1),
                    (row.get("confidence") or "")[:1].lower(),          # l / n / h
                    f'{row.get("acq_date", "")}T{(row.get("acq_time") or "").zfill(4)}Z',
                    row.get("daynight", ""), name,
                ])
                count += 1
            except (KeyError, ValueError):
                continue
        sources.append({"name": name, "region": region, "ok": True, "count": count})
    if not any(s["ok"] for s in sources):
        return None
    return {
        "source": "NASA FIRMS · VIIRS NOAA-20 + NOAA-21 · US, Alaska, Canada · trailing 24 h",
        "fetched": int(time.time()),
        "latest_utc": max((p[4] for p in points), default=None),   # newest detection, for "data as of"
        "sources": sources,
        "fields": ["lon", "lat", "frp_mw", "confidence", "acquired_utc", "daynight", "satellite"],
        "points": points,
    }


@app.get("/api/hotspots")
def hotspots():
    cache = _hotspot_cache
    if cache["body"] is None or time.time() - cache["at"] > HOTSPOT_TTL_S:
        fresh = _fetch_hotspots()
        if fresh:
            cache.update(at=time.time(), body=fresh)
        elif cache["body"] is None:
            return jsonify({"error": "Satellite hotspot feed is unavailable right now."}), 502
    body = dict(cache["body"], stale=time.time() - cache["at"] > HOTSPOT_TTL_S * 2)
    response = jsonify(body)
    response.headers["Cache-Control"] = "public, max-age=300, s-maxage=900"
    return response


# ---------------------------------------------------------------------------------------------
# Live aircraft from the OpenSky Network. OpenSky only allows its own site to call it from a
# browser, and anonymous use is limited (about 400 credits a day per server IP), so the server
# relays it: boxes snap to a 0.5° grid and are cached for 20 s, here and on the CDN, so viewers of
# the same area share one upstream call. Optional OPENSKY_CLIENT_ID / OPENSKY_CLIENT_SECRET (a free
# OpenSky account's API client) raise the limit.
OPENSKY_STATES = "https://opensky-network.org/api/states/all"
OPENSKY_TOKEN = "https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token"
FLIGHT_TTL_S = 20
FLIGHT_FIELDS = ["lon", "lat", "track_deg", "alt_m", "speed_ms", "callsign", "icao24", "country_or_reg", "on_ground", "vrate_ms", "type"]
_flight_cache = {}
_opensky_token = {"value": None, "expires": 0.0}
_opensky_down_until = [0.0]   # after a failure, skip OpenSky for a while instead of waiting on it every time


def _opensky_headers():
    headers = {"User-Agent": "fifi-wildfire-map"}
    cid, secret = os.environ.get("OPENSKY_CLIENT_ID"), os.environ.get("OPENSKY_CLIENT_SECRET")
    if not (cid and secret):
        return headers
    if time.time() > _opensky_token["expires"] - 60:
        try:
            data = urllib.parse.urlencode({"grant_type": "client_credentials", "client_id": cid, "client_secret": secret}).encode()
            with urllib.request.urlopen(urllib.request.Request(OPENSKY_TOKEN, data=data), timeout=15, context=_SSL) as r:
                tok = json.loads(r.read())
            _opensky_token.update(value=tok["access_token"], expires=time.time() + int(tok.get("expires_in", 1800)))
        except Exception:
            _opensky_token.update(value=None, expires=time.time() + 300)   # fall back to anonymous for a bit
    if _opensky_token["value"]:
        headers["Authorization"] = f"Bearer {_opensky_token['value']}"
    return headers


ADSB_LOL = "https://api.adsb.lol/v2/point/{lat:.3f}/{lon:.3f}/{nm}"


def _adsb_lol(lamin, lomin, lamax, lomax):
    """Fallback when OpenSky is unreachable (it blocks many cloud servers): adsb.lol, a free, keyless,
    open-data ADS-B network (ODbL). Point+radius query, then trimmed to the box."""
    lat, lon = (lamin + lamax) / 2, (lomin + lomax) / 2
    half_diag_km = math.hypot((lamax - lamin) * 111, (lomax - lomin) * 111 * math.cos(math.radians(lat))) / 2
    nm = max(10, min(250, int(half_diag_km / 1.852) + 1))
    text = _download(ADSB_LOL.format(lat=lat, lon=lon, nm=nm), timeout=15)
    if not text:
        return None
    planes = []
    for a in json.loads(text).get("ac") or []:
        if a.get("lat") is None or a.get("lon") is None or not (lamin <= a["lat"] <= lamax and lomin <= a["lon"] <= lomax):
            continue
        ground = a.get("alt_baro") == "ground"
        alt_ft = a.get("alt_geom") if isinstance(a.get("alt_geom"), (int, float)) else a.get("alt_baro")
        alt_m = None if ground or not isinstance(alt_ft, (int, float)) else round(alt_ft * 0.3048)
        planes.append([round(a["lon"], 4), round(a["lat"], 4), round(a.get("track") or 0), alt_m,
                       round((a.get("gs") or 0) * 0.5144, 1), (a.get("flight") or "").strip(), a.get("hex", ""),
                       a.get("r") or "", ground, None, a.get("t") or ""])
    return planes


@app.get("/api/flights")
def flights():
    try:
        lamin, lomin, lamax, lomax = (float(request.args[k]) for k in ("lamin", "lomin", "lamax", "lomax"))
    except (KeyError, ValueError):
        return jsonify({"error": "Pass lamin, lomin, lamax and lomax."}), 400
    snap_lo, snap_hi = (lambda v: math.floor(v * 2) / 2), (lambda v: math.ceil(v * 2) / 2)
    lamin, lomin, lamax, lomax = max(-90, snap_lo(lamin)), max(-180, snap_lo(lomin)), min(90, snap_hi(lamax)), min(180, snap_hi(lomax))
    if (lamax - lamin) * (lomax - lomin) > 400:
        return jsonify({"error": "Zoom in to load aircraft.", "zoom_in": True}), 400
    key = (lamin, lomin, lamax, lomax)
    hit = _flight_cache.get(key)
    if not hit or time.time() - hit[0] > FLIGHT_TTL_S:
        url = f"{OPENSKY_STATES}?lamin={lamin}&lomin={lomin}&lamax={lamax}&lomax={lomax}"
        raw, source, planes = None, "OpenSky Network", None
        try:
            if time.time() < _opensky_down_until[0]:
                raise ConnectionError("OpenSky recently unreachable")
            with urllib.request.urlopen(urllib.request.Request(url, headers=_opensky_headers()), timeout=8, context=_SSL) as r:
                raw = json.loads(r.read())
        except Exception as e:
            if not isinstance(e, ConnectionError) or "recently" not in str(e):
                _opensky_down_until[0] = time.time() + 600
            planes = _adsb_lol(lamin, lomin, lamax, lomax)   # OpenSky unreachable or over its limit
            source = "adsb.lol (OpenSky unreachable)"
            if planes is None and not hit:
                return jsonify({"error": "Live aircraft are unavailable right now."}), 502
        if planes is not None:
            hit = (time.time(), {"time": int(time.time()), "box": key, "count": len(planes), "fields": FLIGHT_FIELDS,
                                 "planes": planes, "source": source})
            _flight_cache[key] = hit
        if raw is not None:
            planes = []
            for s in raw.get("states") or []:
                # [icao24, callsign, country, t_pos, t_last, lon, lat, baro_alt, on_ground, velocity, track, v_rate, sensors, geo_alt, squawk, spi, src]
                if s[5] is None or s[6] is None:
                    continue
                planes.append([round(s[5], 4), round(s[6], 4), round(s[10] or 0), s[13] if s[13] is not None else s[7],
                               s[9], (s[1] or "").strip(), s[0], s[2], bool(s[8]), s[11], ""])
            hit = (time.time(), {"time": raw.get("time"), "box": key, "count": len(planes),
                                 "fields": FLIGHT_FIELDS, "planes": planes, "source": source})
            _flight_cache[key] = hit
            if len(_flight_cache) > 200:
                for k in sorted(_flight_cache, key=lambda k: _flight_cache[k][0])[:100]:
                    _flight_cache.pop(k, None)
    response = jsonify(dict(hit[1], age_s=round(time.time() - hit[0])))
    response.headers["Cache-Control"] = f"public, max-age={FLIGHT_TTL_S}, s-maxage={FLIGHT_TTL_S}"
    return response


# ---------------------------------------------------------------------------------------------
# Military aircraft: adsb.lol's public military feed (ADS-B Exchange-style community data, ODbL),
# relayed and cached 60 s so the map updates once a minute.
_mil_cache = {"at": 0.0, "body": None}


@app.get("/api/military")
def military():
    if _mil_cache["body"] is None or time.time() - _mil_cache["at"] > 60:
        text = _download("https://api.adsb.lol/v2/mil", timeout=15)
        if text:
            planes = []
            for a in json.loads(text).get("ac") or []:
                if a.get("lat") is None or a.get("lon") is None:
                    continue
                ground = a.get("alt_baro") == "ground"
                alt = a.get("alt_baro") if isinstance(a.get("alt_baro"), (int, float)) else None
                planes.append([round(a["lon"], 4), round(a["lat"], 4), round(a.get("track") or a.get("true_heading") or 0),
                               None if ground else alt, round(a.get("gs") or 0), (a.get("flight") or "").strip(), a.get("hex", ""),
                               a.get("r") or "", a.get("t") or "", a.get("desc") or a.get("ownOp") or "", ground])
            _mil_cache.update(at=time.time(), body={"source": "adsb.lol military feed (ODbL)", "count": len(planes),
                "fields": ["lon", "lat", "track_deg", "alt_ft", "speed_kt", "callsign", "icao24", "reg", "type", "desc", "on_ground"],
                "planes": planes})
        elif _mil_cache["body"] is None:
            return jsonify({"error": "Military aircraft feed is unavailable right now."}), 502
    response = jsonify(dict(_mil_cache["body"], fetched=int(_mil_cache["at"])))
    response.headers["Cache-Control"] = "public, max-age=60, s-maxage=60"
    return response


# ---------------------------------------------------------------------------------------------
# Public traffic cameras (CCTV): Caltrans (California, 12 districts), WSDOT (Washington), ODOT TripCheck
# (Oregon), NYC DOT (New York City), IDOT Gateway (Illinois, including the Chicago expressways) and the
# City of Austin open data portal (Austin, Texas). Catalog cached 30 min. Stills refresh about once a minute; most Caltrans cameras also have a
# live HLS video stream (wzmedia.dot.ca.gov, browser-playable), which the page plays directly.
# Heading comes from each camera's listed direction (low confidence when it has none); the page lets
# people calibrate heading, tilt, field of view, range and height.
CALTRANS_CCTV = "https://cwwp2.dot.ca.gov/data/d{d}/cctv/cctvStatusD{d:02d}.json"
WSDOT_CCTV = "https://data.wsdot.wa.gov/travelcenter/Cameras.json"
ODOT_CCTV = "https://tripcheck.com/Scripts/map/data/cctvinventory.js"          # TripCheck's public camera list
NYCDOT_CCTV = "https://webcams.nyctmc.org/api/cameras"                           # NYC DOT public webcams
IDOT_CCTV = ("https://services2.arcgis.com/aIrBD8yn1TDTEXoz/arcgis/rest/services/TrafficCamerasTM_Public/FeatureServer/0/query"
             "?where=1%3D1&outFields=OBJECTID,CameraLocation,CameraDirection,SnapShot,TooOld,x,y&returnGeometry=false"
             "&orderByFields=OBJECTID&resultRecordCount=1000&resultOffset={off}&f=json")   # IDOT open data (Gateway)
AUSTIN_CCTV = ("https://data.austintexas.gov/resource/b4k4-adkb.json?camera_status=TURNED_ON"
               "&$select=camera_id,location_name,screenshot_address,location&$limit=5000")   # City of Austin open data
FRAME_HOSTS = {"cwwp2.dot.ca.gov", "images.wsdot.wa.gov", "tripcheck.com", "webcams.nyctmc.org", "cctv.travelmidwest.com", "www.lakecountypassage.com", "cctv.austinmobility.io"}   # the only hosts the frame relay will fetch
COMPASS = {"north": 0, "northbound": 0, "n": 0, "east": 90, "eastbound": 90, "e": 90, "south": 180, "southbound": 180, "s": 180,
           "west": 270, "westbound": 270, "w": 270}
_cctv_cache = {"at": 0.0, "body": None}


def _cctv_catalog():
    if _cctv_cache["body"] is not None and time.time() - _cctv_cache["at"] < 1800:
        return _cctv_cache["body"]
    urls = ([CALTRANS_CCTV.format(d=d) for d in range(1, 13)] + [WSDOT_CCTV, ODOT_CCTV, NYCDOT_CCTV]
            + [IDOT_CCTV.format(off=o) for o in range(0, 5000, 1000)] + [AUSTIN_CCTV])
    with ThreadPoolExecutor(max_workers=8) as pool:
        texts = list(pool.map(lambda u: _download(u, timeout=30), urls))
    cams = []
    for d, text in enumerate(texts[:12], start=1):
        if not text:
            continue
        for row in json.loads(text).get("data") or []:
            c = row.get("cctv") or {}
            loc = c.get("location") or {}
            img = c.get("imageData") or {}
            url = (img.get("static") or {}).get("currentImageURL") or ""
            stream = img.get("streamingVideoURL") or ""
            stream = stream if stream.startswith("https://wzmedia.dot.ca.gov/") and stream.endswith(".m3u8") else None
            if str(c.get("inService")).lower() != "true" or not url.startswith("https://cwwp2.dot.ca.gov/"):
                continue
            try:
                lat, lon = float(loc["latitude"]), float(loc["longitude"])
            except (KeyError, ValueError):
                continue
            hdg = COMPASS.get(str(loc.get("direction") or "").strip().lower())
            name = str(loc.get("locationName") or "").strip() or f"Caltrans D{d} camera"
            elev = loc.get("elevation")
            cams.append([f"ca{d}-{len(cams)}", name, round(lat, 5), round(lon, 5), hdg, "Caltrans", url, 1,
                         float(elev) * 0.3048 if str(elev or "").replace(".", "", 1).isdigit() else None, stream])
    if texts[12]:
        for f in json.loads(texts[12].encode("latin-1", "replace").decode("windows-1252", "replace")).get("features") or []:
            a, g = f.get("attributes") or {}, f.get("geometry") or {}
            url = a.get("ImageURL") or ""
            if not url.startswith("https://images.wsdot.wa.gov/") or g.get("x") is None:
                continue
            lon = g["x"] / 6378137 * 180 / math.pi
            lat = (2 * math.atan(math.exp(g["y"] / 6378137)) - math.pi / 2) * 180 / math.pi
            cams.append([f"wa-{a.get('CameraID')}", str(a.get("CameraTitle") or "WSDOT camera").strip(), round(lat, 5), round(lon, 5),
                         COMPASS.get(str(a.get("CompassDirection") or "").strip().lower()), "WSDOT", url, 0, None, None])
    if texts[13]:   # Oregon
        try:
            for f in json.loads(texts[13]).get("features") or []:
                a = f.get("attributes") or {}
                fn = str(a.get("filename") or "")
                if not fn.lower().endswith(".jpg") or "/" in fn or a.get("latitude") is None:
                    continue
                cams.append([f"or-{a.get('cameraId')}-{a.get('publishedImageId')}", str(a.get("title") or "ODOT camera").strip(),
                             round(float(a["latitude"]), 5), round(float(a["longitude"]), 5), None, "ODOT",
                             "https://tripcheck.com/RoadCams/cams/" + urllib.parse.quote(fn), 0, None, None])
        except (ValueError, TypeError):
            pass
    if texts[14]:   # New York City
        try:
            for c in json.loads(texts[14]):
                url = str(c.get("imageUrl") or "")
                if str(c.get("isOnline")).lower() != "true" or not url.startswith("https://webcams.nyctmc.org/api/cameras/") or c.get("latitude") is None:
                    continue
                cams.append([f"ny-{c.get('id')}", str(c.get("name") or "NYC DOT camera").strip(), round(float(c["latitude"]), 5),
                             round(float(c["longitude"]), 5), None, "NYC DOT", url, 0, None, None])
        except (ValueError, TypeError):
            pass
    for text in texts[15:20]:   # Illinois, in pages of 1,000
        if not text:
            continue
        try:
            for f in json.loads(text).get("features") or []:
                a = f.get("attributes") or {}
                url = str(a.get("SnapShot") or "")
                if str(a.get("TooOld")).lower() == "true" or not url.startswith(("https://cctv.travelmidwest.com/snapshots/", "https://www.lakecountypassage.com/snapshots/")) or a.get("y") is None:
                    continue
                cams.append([f"il-{a.get('OBJECTID')}", str(a.get("CameraLocation") or "IDOT camera").strip(), round(float(a["y"]), 5),
                             round(float(a["x"]), 5), COMPASS.get(str(a.get("CameraDirection") or "").strip().lower()), "IDOT", url, 0, None, None])
        except (ValueError, TypeError):
            pass
    if texts[20]:   # Austin
        try:
            for c in json.loads(texts[20]):
                url = str(c.get("screenshot_address") or "")
                pt = (c.get("location") or {}).get("coordinates") or []
                if not url.startswith("https://cctv.austinmobility.io/image/") or len(pt) != 2:
                    continue
                cams.append([f"atx-{c.get('camera_id')}", str(c.get("location_name") or "Austin camera").strip(), round(float(pt[1]), 5),
                             round(float(pt[0]), 5), None, "Austin", url, 0, None, None])
        except (ValueError, TypeError):
            pass
    if cams:
        _cctv_cache.update(at=time.time(), body={"count": len(cams), "fetched": int(time.time()),
            "fields": ["id", "name", "lat", "lon", "heading_deg", "provider", "image_url", "cors_ok", "elevation_m", "live_video_hls"], "cams": cams,
            "sources": "Caltrans CWWP2, WSDOT Travel Center, ODOT TripCheck, NYC DOT webcams, IDOT Gateway, City of Austin open data (all public)"})
    return _cctv_cache["body"]


@app.get("/api/cctv")
def cctv():
    body = _cctv_catalog()
    if not body:
        return jsonify({"error": "Traffic camera catalogs are unavailable right now."}), 502
    response = jsonify(body)
    response.headers["Cache-Control"] = "public, max-age=900, s-maxage=1800"
    return response


@app.get("/api/cctv/frame")
def cctv_frame():
    url = request.args.get("u", "")
    parsed = urllib.parse.urlparse(url)
    nyc_image = parsed.hostname == "webcams.nyctmc.org" and parsed.path.startswith("/api/cameras/") and parsed.path.endswith("/image")
    if parsed.scheme != "https" or parsed.hostname not in FRAME_HOSTS or not (parsed.path.lower().endswith((".jpg", ".jpeg")) or nyc_image):
        return jsonify({"error": "Only public DOT camera images can be relayed."}), 400
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "fifi-wildfire-map"})
        with urllib.request.urlopen(req, timeout=10, context=_SSL) as r:
            if not r.headers.get_content_type().startswith("image/"):
                return jsonify({"error": "Camera image unavailable."}), 502
            data = r.read(3 * 1024 * 1024)
    except Exception:
        return jsonify({"error": "Camera image unavailable."}), 502
    from flask import Response
    response = Response(data, mimetype="image/jpeg")
    response.headers["Cache-Control"] = "public, max-age=60, s-maxage=60"   # one frame per minute
    response.headers["Access-Control-Allow-Origin"] = "*"
    return response


# ---------------------------------------------------------------------------------------------
# Google Photorealistic 3D Tiles, relayed so the key never reaches the browser. A visitor first asks
# /api/3d/session for a pass: the private access code gets a long pass, everyone else a 60-second
# preview, then a cool-down. The pass is a signed, HttpOnly cookie; the relay below checks it on every
# tile request and adds the key server-side. Tiles are not cached (Google's terms).
G3D_PREVIEW_S = 60
G3D_COOLDOWN_S = 3600
G3D_OWNER_S = 12 * 3600
G3D_UPSTREAM = "https://tile.googleapis.com/v1/3dtiles/"
_g3d_recent = {}   # best effort per instance; the cookie is the main limit


def maps3d_key():
    return (os.environ.get("GOOGLE_MAPS_3D_KEY") or "").strip()


def _g3d_sign(value: str) -> str:
    secret = hashlib.sha256(b"fifi-g3d:" + maps3d_key().encode()).digest()
    return value + "." + hmac.new(secret, value.encode(), hashlib.sha256).hexdigest()[:32]


def _g3d_read(cookie) -> float:
    """Expiry time of a valid signed cookie, else 0."""
    if not cookie or "." not in cookie:
        return 0.0
    value = cookie.rsplit(".", 1)[0]
    if not hmac.compare_digest(_g3d_sign(value), cookie):
        return 0.0
    try:
        return float(value.split(":")[0])
    except ValueError:
        return 0.0


def _client_ip() -> str:
    return (request.headers.get("X-Forwarded-For", "").split(",")[0].strip() or request.remote_addr or "?")


@app.post("/api/3d/session")
def g3d_session():
    if not maps3d_key():
        return jsonify({"error": "3D tiles are not set up on this site."}), 404
    now = time.time()
    owner = code_matches(request.headers.get("X-Access-Code", "").strip())
    if not owner:
        left = _g3d_read(request.cookies.get("g3d"))
        if left > now:   # a preview already running: keep its clock
            return jsonify({"ok": True, "owner": False, "seconds": int(left - now)})
        cool = max(_g3d_read(request.cookies.get("g3d_cd")), _g3d_recent.get(_client_ip(), 0) + G3D_COOLDOWN_S)
        if cool > now:
            return jsonify({"error": "cooldown", "retry_s": int(cool - now)}), 429
    seconds = G3D_OWNER_S if owner else G3D_PREVIEW_S
    response = jsonify({"ok": True, "owner": owner, "seconds": seconds})
    secure = request.is_secure or request.headers.get("X-Forwarded-Proto") == "https"
    response.set_cookie("g3d", _g3d_sign(f"{now + seconds:.0f}:{'o' if owner else 'p'}"), max_age=seconds,
                        httponly=True, secure=secure, samesite="Strict", path="/")
    if not owner:
        _g3d_recent[_client_ip()] = now
        response.set_cookie("g3d_cd", _g3d_sign(f"{now + G3D_COOLDOWN_S:.0f}:c"), max_age=G3D_COOLDOWN_S,
                            httponly=True, secure=secure, samesite="Strict", path="/")
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/v1/3dtiles/<path:sub>")
def g3d_relay(sub):
    if not maps3d_key():
        return jsonify({"error": "3D tiles are not set up on this site."}), 404
    if _g3d_read(request.cookies.get("g3d")) <= time.time():
        return jsonify({"error": "3D preview ended."}), 403
    if ".." in sub or not (sub == "root.json" or sub.startswith("datasets/")):
        return jsonify({"error": "Not a 3D tiles path."}), 400
    query = urllib.parse.urlencode([(k, v) for k, v in request.args.items(multi=True) if k != "key"])
    url = G3D_UPSTREAM + urllib.parse.quote(sub) + ("?" + query if query else "")
    req = urllib.request.Request(url, headers={"X-Goog-Api-Key": maps3d_key(), "User-Agent": "fifi-wildfire-map",
                                               "Referer": "https://fifi-tan.vercel.app/"})
    from flask import Response
    try:
        with urllib.request.urlopen(req, timeout=20, context=_SSL) as r:
            data, ctype, status = r.read(), r.headers.get("Content-Type", "application/octet-stream"), r.status
    except urllib.error.HTTPError as e:
        return jsonify({"error": f"Google 3D Tiles returned {e.code}."}), (e.code if e.code in (400, 403, 404, 429) else 502)
    except Exception:
        return jsonify({"error": "Google 3D Tiles unavailable."}), 502
    response = Response(data, status=status, mimetype=ctype.split(";")[0])
    response.headers["Cache-Control"] = "private, no-store"
    return response


# ---------------------------------------------------------------------------------------------
# Satellite orbits (TLEs) from CelesTrak. CelesTrak updates every 2 hours and refuses (403) a repeat
# download of unchanged data from the same IP, so each set is cached for 2 hours here and on the CDN.
# "sparse" = satellites whose sensors detect fires or burn scars (from the small weather + resource
# groups); "full" = every active satellite (~15,000). If the server is refused, the page falls back to
# fetching CelesTrak from the visitor's browser. FIFI_TLE_DIR (local .txt files) is for offline testing.
CELESTRAK = "https://celestrak.org/NORAD/elements/gp.php?GROUP={}&FORMAT=tle"
TLE_GROUPS = {"sparse": ["weather", "resource"], "full": ["active"]}
TLE_TTL_S = 2 * 3600
FIRE_SATELLITES = {   # NORAD id: (short name, sensor, swath km; 0 = geostationary full disk)
    43013: ("NOAA-20", "VIIRS", 3060), 54234: ("NOAA-21", "VIIRS", 3060), 27424: ("Aqua", "MODIS", 2330),
    39084: ("Landsat 8", "OLI/TIRS", 185), 49260: ("Landsat 9", "OLI-2/TIRS-2", 185),
    40697: ("Sentinel-2A", "MSI", 290), 42063: ("Sentinel-2B", "MSI", 290), 60989: ("Sentinel-2C", "MSI", 290),
    41335: ("Sentinel-3A", "SLSTR", 1400), 43437: ("Sentinel-3B", "SLSTR", 1400),
    51850: ("GOES-18", "ABI", 0), 60133: ("GOES-19", "ABI", 0),
}
_tle_cache = {}   # set -> {"at": t, "sats": [(name, l1, l2)]}


def _parse_tles(text):
    lines = [l.rstrip() for l in text.splitlines() if l.strip()]
    return [(lines[i].strip(), lines[i + 1], lines[i + 2]) for i in range(0, len(lines) - 2)
            if lines[i + 1].startswith("1 ") and lines[i + 2].startswith("2 ") and not lines[i].startswith(("1 ", "2 "))]


def _tles(which):
    hit = _tle_cache.get(which)
    if hit and time.time() - hit["at"] < TLE_TTL_S:
        return hit["sats"]
    sats, local = [], os.environ.get("FIFI_TLE_DIR")
    for group in TLE_GROUPS[which]:
        if local:
            path = Path(local) / f"ct_{group}.txt"
            text = path.read_text() if path.exists() else None
        else:
            text = _download(CELESTRAK.format(group), timeout=90)   # "active" is ~2.6 MB
        if text and not text.startswith("GP data has not updated"):
            sats += _parse_tles(text)
    if sats:
        _tle_cache[which] = {"at": time.time(), "sats": sats}
        return sats
    return hit["sats"] if hit else None   # keep serving the last good copy


def _describe(name, l1, l2):
    info = FIRE_SATELLITES.get(int(l1[2:7]))
    if info:
        return {"name": info[0], "l1": l1, "l2": l2, "sensor": info[1], "swath_km": info[2], "fire": True}
    return {"name": name, "l1": l1, "l2": l2}


@app.get("/api/satellites")
def satellites():
    which = "full" if request.args.get("set") == "full" else "sparse"
    sats = _tles(which)
    if not sats:
        return jsonify({"error": "Satellite orbits are unavailable from the server right now.", "fallback": True,
                        "groups": TLE_GROUPS[which]}), 502
    seen, out = set(), []
    for name, l1, l2 in sats:
        sat_id = int(l1[2:7])
        if sat_id in seen or (which == "sparse" and sat_id not in FIRE_SATELLITES):
            continue
        seen.add(sat_id)
        out.append(_describe(name, l1, l2))
    out.sort(key=lambda s: not s.get("fire"))   # fire-detection satellites first
    response = jsonify({"set": which, "count": len(out), "fetched": int(_tle_cache[which]["at"]), "source": "CelesTrak",
                        "fire_ids": {str(k): v for k, v in FIRE_SATELLITES.items()}, "sats": out})
    response.headers["Cache-Control"] = "public, max-age=3600, s-maxage=7200"
    return response


@app.get("/api/config")
def config():
    return jsonify({
        "server_key": bool(server_key()),
        "access_code_required": bool(server_key() and access_code()),
        "columns": COLUMNS,
        "max_upload_mb": MAX_UPLOAD_MB,
        # Transparency: which model each kind of visitor gets, and what a call costs.
        "models": {
            role: {"id": model, "thinking": thinking, "label": PRICING.get(model, {}).get("label", model),
                   "free_tier": PRICING.get(model, {}).get("free_tier"),
                   "usd_per_1m": dict(zip(("input", "output"), current_rates(model) or (None, None)))}
            for role, model, thinking in (("own_key", PUBLIC_MODEL, PUBLIC_THINKING),
                                          ("access_link", OWNER_MODEL, OWNER_THINKING))
        },
        "pricing_source": PRICING_SOURCE,
        "calls_per_form": 1,
        # Google Photorealistic 3D Tiles: the key stays on the server (see /api/3d/session).
        "maps3d": bool(maps3d_key()),
        "maps3d_preview_s": G3D_PREVIEW_S,
        # Optional TomTom key for live traffic flow tiles (browser-visible; restrict it to this site).
        "tomtom_key": os.environ.get("TOMTOM_API_KEY") or None,
    })


@app.post("/api/access")
def check_access():
    """Lets the page confirm an access code before saving it."""
    ok = bool(server_key()) and code_matches(request.headers.get("X-Access-Code", "").strip())
    return jsonify({"ok": ok}), (200 if ok else 401)


@app.post("/api/extract")
def extract():
    api_key, owner, problem = resolve_key()
    if problem:
        return jsonify({"error": problem}), 401
    model, thinking = (OWNER_MODEL, OWNER_THINKING) if owner else (PUBLIC_MODEL, PUBLIC_THINKING)

    upload = request.files.get("file")
    if not upload or not upload.filename:
        return jsonify({"error": "No file uploaded."}), 400

    mime_type = MIME_TYPES.get(Path(upload.filename).suffix.lower())
    if not mime_type:
        return jsonify({"error": "Unsupported file type. Use PNG, JPG, WEBP or PDF."}), 400

    client = genai.Client(api_key=api_key, http_options=genai_types.HttpOptions(
        api_version=API_VERSION, timeout=GEMINI_TIMEOUT_MS))
    try:
        data, usage = extract_form(client, upload.read(), mime_type, model, thinking)
    except genai_errors.ClientError as e:
        if e.code == 429:
            return jsonify({"error": "Gemini rate limit reached. Wait a minute and try again."}), 429
        if e.code in (400, 401, 403) and "API key" in str(e):
            return jsonify({"error": "Gemini rejected the API key. Check it and try again."}), 401
        return jsonify({"error": f"Gemini error: {e.message or e}"}), 502
    except genai_errors.APIError as e:
        return jsonify({"error": f"Gemini is unavailable right now ({e.code}). Try again shortly."}), 502
    except ValueError:
        return jsonify({"error": "Gemini returned data that couldn't be read. Try again."}), 502
    except Exception as e:  # network errors and timeouts from the HTTP client
        if "timeout" in type(e).__name__.lower() or "timed out" in str(e).lower():
            return jsonify({"error": "Gemini took too long on this form. Press Extract data to try again."}), 504
        return jsonify({"error": "Couldn't reach Gemini. Try again shortly."}), 502

    if data.get("is_ics204") is False:
        # Safety net: the browser already skips non-204 pages, but a photo of another form can slip through.
        detected = str(data.get("detected_form") or "another document")[:60]
        return jsonify({"error": f"Not an ICS-204 (looks like {detected}). Skipped.",
                        "not_ics204": True, "detected_form": detected, "model": model, "usage": usage}), 422

    rows = flatten(data, upload.filename)
    return jsonify({"rows": rows, "model": model, "usage": usage,
                    "review_needed": sum(1 for r in rows if r.get("review_needed") == "Y"),
                    "form_review_note": rows[0].get("form_review_note", "") if rows else ""})


@app.errorhandler(413)
def too_large(_):
    return jsonify({"error": f"File is larger than {MAX_UPLOAD_MB} MB."}), 413


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8080))
    print(f"ICS-204 Extractor: http://localhost:{port}")
    app.run(host="0.0.0.0", port=port, debug=os.environ.get("FLASK_DEBUG") == "1")
