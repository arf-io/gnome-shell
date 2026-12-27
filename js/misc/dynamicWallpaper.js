// Dynamic wallpapers: Apple's multi-image HEIC wallpapers that change with
// the time of day or the position of the sun, or between light and dark.
//
// Metadata (measured on real Apple files, see the arch-mac-gnome notes): one
// XMP packet on the primary image with exactly one attribute
// apple_desktop:solar | apple_desktop:h24 | apple_desktop:apr
// (xmlns:apple_desktop="http://ns.apple.com/namespace/1.0/") whose value is a
// base64 binary property list:
//   solar: {si: [{a: altitude°, z: azimuth°, i: frame}, ...], ap: {l, d}}
//   h24:   {ti: [{t: fraction of the day (0 = midnight), i: frame}], ap: {l, d}}
//   apr:   {l: frame, d: frame}
// Frame indices count the top-level images in libheif's order.
//
// An h24 file with a picture for every hour or more often, each listed once and
// their number dividing the day evenly, gets equal slots instead: 96 pictures
// are a new one every 15 minutes (evenDay below).
//
// This module is pure logic (no shell state), so that it can be tested alone:
// parsing, sun position, and the schedule (which frames to show, blended how).

import GLib from 'gi://GLib';

const MAX_DEPTH = 32;

/**
 * Parses an Apple binary property list (bplist00).
 *
 * @param {Uint8Array} bytes
 * @returns {*} the top object
 */
export function parseBinaryPlist(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = new TextDecoder().decode(bytes.subarray(0, 8));
    if (magic !== 'bplist00')
        throw new Error('not a binary plist');
    if (bytes.length < 8 + 32)
        throw new Error('truncated binary plist');

    const trailer = bytes.length - 32;
    const offsetSize = view.getUint8(trailer + 6);
    const refSize = view.getUint8(trailer + 7);
    const numObjects = Number(view.getBigUint64(trailer + 8));
    const topObject = Number(view.getBigUint64(trailer + 16));
    const tableOffset = Number(view.getBigUint64(trailer + 24));

    if (![1, 2, 4, 8].includes(offsetSize) || ![1, 2, 4, 8].includes(refSize) ||
        numObjects > 100000 || tableOffset + numObjects * offsetSize > trailer)
        throw new Error('bad binary plist trailer');

    const readUInt = (pos, size) => {
        if (pos + size > bytes.length)
            throw new Error('binary plist out of bounds');
        switch (size) {
        case 1: return view.getUint8(pos);
        case 2: return view.getUint16(pos);
        case 4: return view.getUint32(pos);
        case 8: return Number(view.getBigUint64(pos));
        default: throw new Error(`bad integer size ${size}`);
        }
    };

    const offsets = [];
    for (let i = 0; i < numObjects; i++)
        offsets.push(readUInt(tableOffset + i * offsetSize, offsetSize));

    const readObject = (ref, depth) => {
        if (depth > MAX_DEPTH)
            throw new Error('binary plist nested too deeply');
        if (ref >= numObjects)
            throw new Error('bad object reference');
        let pos = offsets[ref];
        const marker = readUInt(pos, 1);
        const type = marker >> 4;
        const info = marker & 0xf;
        pos++;

        const readLength = () => {
            if (info !== 0xf)
                return info;
            const intMarker = readUInt(pos, 1);
            const size = 1 << (intMarker & 0xf);
            const length = readUInt(pos + 1, size);
            pos += 1 + size;
            return length;
        };

        switch (type) {
        case 0x0:
            if (info === 0x8)
                return false;
            return info === 0x9 ? true : null;
        case 0x1: {
            const size = 1 << info;
            if (size === 8)
                return Number(view.getBigInt64(pos));
            return readUInt(pos, size);
        }
        case 0x2:
            if (info === 2)
                return view.getFloat32(pos);
            if (info === 3)
                return view.getFloat64(pos);
            throw new Error('bad real');
        case 0x3:
            return new Date((978307200 + view.getFloat64(pos)) * 1000);
        case 0x4: {
            const length = readLength();
            return bytes.slice(pos, pos + length);
        }
        case 0x5: {
            const length = readLength();
            return new TextDecoder('ascii').decode(bytes.subarray(pos, pos + length));
        }
        case 0x6: {
            const length = readLength();
            let s = '';
            for (let i = 0; i < length; i++)
                s += String.fromCharCode(view.getUint16(pos + 2 * i));
            return s;
        }
        case 0xa: {
            const length = readLength();
            const array = [];
            for (let i = 0; i < length; i++)
                array.push(readObject(readUInt(pos + i * refSize, refSize), depth + 1));
            return array;
        }
        case 0xd: {
            const length = readLength();
            const dict = {};
            for (let i = 0; i < length; i++) {
                const key = readObject(readUInt(pos + i * refSize, refSize), depth + 1);
                const value = readObject(readUInt(pos + (length + i) * refSize, refSize), depth + 1);
                dict[String(key)] = value;
            }
            return dict;
        }
        default:
            throw new Error(`unsupported binary plist object type ${type}`);
        }
    };

    return readObject(topObject, 0);
}

function _frameIndex(value, nFrames) {
    if (!Number.isInteger(value) || value < 0 || value >= nFrames)
        throw new Error(`bad frame index ${value}`);
    return value;
}

/**
 * Extracts the dynamic wallpaper description from an XMP packet.
 *
 * @param {string} xmp the XMP packet of the primary image
 * @param {number} nFrames the number of top-level images
 * @returns {object|null} null if the file is not a dynamic wallpaper, else
 *   {kind: 'solar', positions: [{altitude, azimuth, frame}], light, dark} or
 *   {kind: 'h24', times: [{time, frame}], light, dark} or
 *   {kind: 'apr', light, dark}
 */
export function parseMetadata(xmp, nFrames) {
    const match = /apple_desktop:(solar|h24|apr)\s*=\s*["']([A-Za-z0-9+/=\s]+)["']/.exec(xmp ?? '') ??
        /<apple_desktop:(solar|h24|apr)>\s*([A-Za-z0-9+/=\s]+?)\s*<\/apple_desktop:\1>/.exec(xmp ?? '');
    if (!match)
        return null;

    const [, kind, base64] = match;
    const plist = parseBinaryPlist(GLib.base64_decode(base64.replace(/\s+/g, '')));
    if (typeof plist !== 'object' || plist === null)
        throw new Error('dynamic wallpaper metadata is not a dictionary');

    const appearance = kind === 'apr' ? plist : plist.ap;
    const light = appearance && Number.isInteger(appearance.l) ? _frameIndex(appearance.l, nFrames) : 0;
    const dark = appearance && Number.isInteger(appearance.d) ? _frameIndex(appearance.d, nFrames) : light;

    if (kind === 'apr')
        return {kind, light, dark};

    if (kind === 'solar') {
        if (!Array.isArray(plist.si) || plist.si.length === 0)
            throw new Error('solar metadata without positions');
        const positions = plist.si.map(p => ({
            altitude: Number(p.a),
            azimuth: Number(p.z),
            frame: _frameIndex(p.i, nFrames),
        }));
        if (positions.some(p => !Number.isFinite(p.altitude) || !Number.isFinite(p.azimuth)))
            throw new Error('bad solar position');
        return {kind, positions, light, dark};
    }

    if (!Array.isArray(plist.ti) || plist.ti.length === 0)
        throw new Error('h24 metadata without times');
    const times = plist.ti.map(p => ({
        time: Number(p.t),
        frame: _frameIndex(p.i, nFrames),
    }));
    if (times.some(p => !Number.isFinite(p.time)))
        throw new Error('bad h24 time');
    return {kind, times, light, dark};
}

const RAD = Math.PI / 180;

/**
 * Position of the sun (NOAA's approximation, good to a fraction of a degree).
 *
 * @param {Date} date
 * @param {number} latitude degrees north
 * @param {number} longitude degrees east
 * @returns {{altitude: number, azimuth: number}} degrees; azimuth clockwise
 *   from north
 */
export function sunPosition(date, latitude, longitude) {
    const jd = date.getTime() / 86400000 + 2440587.5;
    const t = (jd - 2451545) / 36525;
    const l0 = (280.46646 + t * (36000.76983 + t * 0.0003032)) % 360;
    const m = 357.52911 + t * (35999.05029 - 0.0001537 * t);
    const e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t);
    const c = Math.sin(m * RAD) * (1.914602 - t * (0.004817 + 0.000014 * t)) +
        Math.sin(2 * m * RAD) * (0.019993 - 0.000101 * t) +
        Math.sin(3 * m * RAD) * 0.000289;
    const trueLong = l0 + c;
    const omega = 125.04 - 1934.136 * t;
    const lambda = trueLong - 0.00569 - 0.00478 * Math.sin(omega * RAD);
    const eps0 = 23 + (26 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60) / 60;
    const eps = eps0 + 0.00256 * Math.cos(omega * RAD);
    const decl = Math.asin(Math.sin(eps * RAD) * Math.sin(lambda * RAD)) / RAD;

    const y = Math.tan(eps * RAD / 2) ** 2;
    const eqTime = 4 / RAD * (y * Math.sin(2 * l0 * RAD) -
        2 * e * Math.sin(m * RAD) +
        4 * e * y * Math.sin(m * RAD) * Math.cos(2 * l0 * RAD) -
        0.5 * y * y * Math.sin(4 * l0 * RAD) -
        1.25 * e * e * Math.sin(2 * m * RAD));

    const utcMinutes = date.getUTCHours() * 60 + date.getUTCMinutes() +
        date.getUTCSeconds() / 60;
    const trueSolarTime = ((utcMinutes + eqTime + 4 * longitude) % 1440 + 1440) % 1440;
    let hourAngle = trueSolarTime / 4 - 180;
    if (hourAngle < -180)
        hourAngle += 360;

    const latR = latitude * RAD;
    const declR = decl * RAD;
    const haR = hourAngle * RAD;
    const cosZenith = Math.sin(latR) * Math.sin(declR) +
        Math.cos(latR) * Math.cos(declR) * Math.cos(haR);
    const zenith = Math.acos(Math.min(1, Math.max(-1, cosZenith)));
    const altitude = 90 - zenith / RAD;

    const azimuth = (Math.atan2(Math.sin(haR),
        Math.cos(haR) * Math.sin(latR) - Math.tan(declR) * Math.cos(latR)) / RAD + 180) % 360;

    return {altitude, azimuth};
}

function _angularDistance(a1, z1, a2, z2) {
    const cosD = Math.sin(a1 * RAD) * Math.sin(a2 * RAD) +
        Math.cos(a1 * RAD) * Math.cos(a2 * RAD) * Math.cos((z1 - z2) * RAD);
    return Math.acos(Math.min(1, Math.max(-1, cosD))) / RAD;
}

function _localMidnight(date) {
    const midnight = new Date(date);
    midnight.setHours(0, 0, 0, 0);
    return midnight;
}

// Without a location, solar positions are mapped on an idealized day (sun
// rising due east at 6:00, culminating at 12:00, setting due west at 18:00).
function _idealTimeOfDay(altitude, azimuth) {
    const morning = azimuth < 180;
    const hours = altitude >= 0
        ? (90 - Math.min(altitude, 90)) / 15
        : 6 + Math.min(-altitude, 90) / 15;
    const t = morning ? 12 - hours : 12 + hours;
    return ((t % 24) + 24) % 24 / 24;
}

// From this many pictures on, an h24 file is shown one picture per equal part
// of the day. Files with fewer keep their own, uneven, times.
const EVEN_DAY_MIN_PICTURES = 24;

function _isEvenCount(n) {
    return n >= EVEN_DAY_MIN_PICTURES && 1440 % n === 0;
}

// Keyframes that stand for equal slots from midnight
function _isEvenDay(keyframes) {
    const n = keyframes.length;
    return _isEvenCount(n) && keyframes.every(({time}, i) => time === i / n);
}

/**
 * Turns a dynamic wallpaper into the day's keyframes: when (fraction of the
 * local day) each frame is current.
 *
 * @param {object} metadata the result of parseMetadata()
 * @param {Date} date the day
 * @param {{latitude: number, longitude: number}|null} location for solar
 *   wallpapers; without it, an idealized sun path is used
 * @returns {Array<{time: number, frame: number}>} sorted by time, consecutive
 *   duplicates merged. For an h24 file with an even day, the pictures in the
 *   order of their own times, at the starts of equal slots.
 */
export function getKeyframes(metadata, date, location) {
    let keyframes;

    if (metadata.kind === 'h24') {
        keyframes = metadata.times.map(({time, frame}) => ({
            time: ((time % 1) + 1) % 1,
            frame,
        }));
    } else if (metadata.kind === 'solar' && location) {
        // For each position, the time today when the sun is closest to it
        const midnight = _localMidnight(date).getTime();
        const samples = [];
        for (let minute = 0; minute < 1440; minute += 5) {
            const sample = sunPosition(new Date(midnight + minute * 60000),
                location.latitude, location.longitude);
            samples.push({minute, ...sample});
        }
        keyframes = metadata.positions.map(({altitude, azimuth, frame}) => {
            let best = samples[0];
            let bestDistance = Infinity;
            for (const s of samples) {
                const d = _angularDistance(altitude, azimuth, s.altitude, s.azimuth);
                if (d < bestDistance) {
                    bestDistance = d;
                    best = s;
                }
            }
            return {time: best.minute / 1440, frame};
        });
    } else if (metadata.kind === 'solar') {
        keyframes = metadata.positions.map(({altitude, azimuth, frame}) => ({
            time: _idealTimeOfDay(altitude, azimuth),
            frame,
        }));
    } else {
        return [{time: 0, frame: metadata.light}];
    }

    keyframes.sort((a, b) => a.time - b.time);

    const n = keyframes.length;
    if (metadata.kind === 'h24' && _isEvenCount(n) &&
        new Set(keyframes.map(k => k.frame)).size === n)
        return keyframes.map(({frame}, i) => ({time: i / n, frame}));

    const merged = [];
    for (const keyframe of keyframes) {
        if (merged.length === 0 || merged.at(-1).frame !== keyframe.frame)
            merged.push(keyframe);
    }
    return merged;
}

// Longest crossfade into the next keyframe
const MAX_TRANSITION = 30 / 1440;
// How often to update the blend during a crossfade
const TRANSITION_STEP_SECONDS = 30;

/**
 * Which frames to show now.
 *
 * Each keyframe holds until a crossfade (up to 30 minutes, at most half the
 * gap) leads into the next one. In an even day one picture holds for its whole
 * slot, by what the clock says, and the next replaces it without a blend.
 *
 * @param {Array<{time: number, frame: number}>} keyframes from getKeyframes()
 * @param {Date} date now
 * @returns {{from: number, to: number, progress: number, nextUpdate: number}}
 *   frames to blend (progress 0 = from only), and seconds until it changes
 */
export function schedule(keyframes, date) {
    const midnight = _localMidnight(date);
    const now = (date.getTime() - midnight.getTime()) / 86400000;

    if (keyframes.length === 1) {
        const frame = keyframes[0].frame;
        return {from: frame, to: frame, progress: 0, nextUpdate: 3600};
    }

    if (_isEvenDay(keyframes)) {
        // The clock's time, not the time passed since midnight: they differ on
        // the days the clock jumps
        const ms = ((date.getHours() * 60 + date.getMinutes()) * 60 +
            date.getSeconds()) * 1000 + date.getMilliseconds();
        const n = keyframes.length;
        const k = Math.floor(ms * n / 86400000);
        const frame = keyframes[k].frame;
        return {
            from: frame,
            to: frame,
            progress: 0,
            nextUpdate: Math.max(1, Math.ceil(((k + 1) * 86400000 / n - ms) / 1000)),
        };
    }

    // Current keyframe: the last one at or before now (wrapping to yesterday)
    let k = keyframes.length - 1;
    for (let i = 0; i < keyframes.length; i++) {
        if (keyframes[i].time <= now)
            k = i;
    }
    const current = keyframes[k];
    const next = keyframes[(k + 1) % keyframes.length];

    let start = current.time;
    if (start > now)
        start -= 1;
    let end = next.time;
    while (end <= start)
        end += 1;

    const transition = Math.min(MAX_TRANSITION, (end - start) / 2);
    const fadeStart = end - transition;

    if (now < fadeStart) {
        return {
            from: current.frame,
            to: current.frame,
            progress: 0,
            nextUpdate: Math.max(1, Math.ceil((fadeStart - now) * 86400)),
        };
    }

    return {
        from: current.frame,
        to: next.frame,
        progress: Math.min(1, Math.max(0, (now - fadeStart) / transition)),
        nextUpdate: Math.min(TRANSITION_STEP_SECONDS, Math.max(1, Math.ceil((end - now) * 86400))),
    };
}
