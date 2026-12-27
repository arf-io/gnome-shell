// Test cases for dynamic wallpaper metadata and scheduling; run in UTC

import GLib from 'gi://GLib';

import {
    getKeyframes, parseBinaryPlist, parseMetadata, schedule, sunPosition,
} from 'resource:///org/gnome/shell/misc/dynamicWallpaper.js';

// Binary property lists, as written by Python's plistlib
const PLISTS = {
    // {l: 0, d: 1}
    apr: 'YnBsaXN0MDDSAQIDBFFkUWwQARAACA0PERMAAAAAAAABAQAAAAAAAAAFAAAAAAAAAAAAAAAAAAAAFQ==',
    // {ti: [{t: 0.25, i: 0}, {t: 0.75, i: 1}], ap: {l: 0, d: 1}}
    h24: 'YnBsaXN0MDDSAQIDCFJhcFJ0adIEBQYHUWRRbBABEACiCQ3SCgsHDFFpUXQjP9AAAAAAAADSCgsGDiM/6AAAAAAAAAgNEBMYGhweICMoKiw1OgAAAAAAAAEBAAAAAAAAAA8AAAAAAAAAAAAAAAAAAABD',
    // {si: [{a: -20, z: 0, i: 0}, {a: 45, z: 180, i: 1}]}
    solar: 'YnBsaXN0MDDRAQJSc2miAwrTBAUGBwgJUWFRaVF6I8A0AAAAAAAAEAAjAAAAAAAAAADTBAUGCwwNI0BGgAAAAAAAEAEjQGaAAAAAAAAICw4RGBocHicpMjlCRAAAAAAAAAEBAAAAAAAAAA4AAAAAAAAAAAAAAAAAAABN',
    // {si: []}
    noPositions: 'YnBsaXN0MDDRAQJSc2mgCAsOAAAAAAAAAQEAAAAAAAAAAwAAAAAAAAAAAAAAAAAAAA8=',
    // {t: true, f: false, n: -5, big: 70000, r: 1.5, s: 'é',
    //  a: 'ascii' * 5, d: b'\x01\x02'}
    types: 'YnBsaXN0MDDYAQIDBAUGBwgJCgsMDQ4PEFFhU2JpZ1FkUWZRblFyUXNRdF8QGWFzY2lpYXNjaWlhc2NpaWFzY2lpYXNjaWkSAAERcEIBAggT//////////sjP/gAAAAAAABhAOkJCBkbHyEjJScpK0dMT1BZYmUAAAAAAAABAQAAAAAAAAARAAAAAAAAAAAAAAAAAAAAZg==',
    // an array nested 36 deep
    nested: 'YnBsaXN0MDChAaECoQOhBKEFoQahB6EIoQmhCqELoQyhDaEOoQ+hEKERoRKhE6EUoRWhFqEXoRihGaEaoRuhHKEdoR6hH6EgoSGhIqEjoSQQAQgKDA4QEhQWGBocHiAiJCYoKiwuMDI0Njg6PD5AQkRGSEpMTlAAAAAAAAABAQAAAAAAAAAlAAAAAAAAAAAAAAAAAAAAUg==',
};

const decode = name => GLib.base64_decode(PLISTS[name]);

const xmp = (kind, name) =>
    `<rdf:Description apple_desktop:${kind}="${PLISTS[name]}"/>`;

const at = (hours, minutes = 0) => new Date(Date.UTC(2026, 5, 21, hours, minutes));

describe('parseBinaryPlist()', () => {
    it('reads the types found in wallpaper metadata', () => {
        expect(parseBinaryPlist(decode('types'))).toEqual({
            t: true, f: false, n: -5, big: 70000, r: 1.5, s: 'é',
            a: 'asciiasciiasciiasciiascii', d: new Uint8Array([1, 2]),
        });
    });

    it('refuses other data', () => {
        const bytes = text => new TextEncoder().encode(text);
        expect(() => parseBinaryPlist(bytes('<?xml version="1.0"?>')))
            .toThrowError(/not a binary plist/);
        expect(() => parseBinaryPlist(bytes('bplist00')))
            .toThrowError(/truncated/);
    });

    it('refuses a cut off plist', () => {
        const whole = decode('h24');
        expect(() => parseBinaryPlist(whole.slice(0, whole.length - 5)))
            .toThrowError(Error);
    });

    it('refuses objects nested too deeply', () => {
        expect(() => parseBinaryPlist(decode('nested')))
            .toThrowError(/nested too deeply/);
    });

    it('only ever throws or returns for damaged data', () => {
        const whole = decode('h24');
        for (let i = 8; i < whole.length; i++) {
            const damaged = new Uint8Array(whole);
            damaged[i] ^= 0xff;
            try {
                parseBinaryPlist(damaged);
            } catch (e) {
                expect(e instanceof Error).toBeTrue();
            }
        }
    });
});

describe('parseMetadata()', () => {
    it('reads light and dark frames', () => {
        expect(parseMetadata(xmp('apr', 'apr'), 2))
            .toEqual({kind: 'apr', light: 0, dark: 1});
    });

    it('reads times of day', () => {
        expect(parseMetadata(xmp('h24', 'h24'), 2)).toEqual({
            kind: 'h24', light: 0, dark: 1,
            times: [{time: 0.25, frame: 0}, {time: 0.75, frame: 1}],
        });
    });

    it('reads sun positions, also from the element form', () => {
        const element =
            `<apple_desktop:solar>${PLISTS.solar}</apple_desktop:solar>`;
        expect(parseMetadata(element, 2)).toEqual({
            kind: 'solar', light: 0, dark: 0,
            positions: [
                {altitude: -20, azimuth: 0, frame: 0},
                {altitude: 45, azimuth: 180, frame: 1},
            ],
        });
    });

    it('returns null for an ordinary picture', () => {
        expect(parseMetadata(null, 1)).toBeNull();
        expect(parseMetadata('<x:xmpmeta/>', 1)).toBeNull();
    });

    it('refuses frames the file does not have', () => {
        expect(() => parseMetadata(xmp('apr', 'apr'), 1))
            .toThrowError(/bad frame index/);
        expect(() => parseMetadata(xmp('h24', 'h24'), 1))
            .toThrowError(/bad frame index/);
    });

    it('refuses solar metadata without positions', () => {
        expect(() => parseMetadata(xmp('solar', 'noPositions'), 2))
            .toThrowError(/without positions/);
    });
});

describe('sunPosition()', () => {
    it('finds the midsummer noon sun over London', () => {
        const {altitude, azimuth} = sunPosition(at(12), 51.5, 0);
        expect(altitude).toBeCloseTo(61.9, 0);
        expect(Math.abs(azimuth - 180)).toBeLessThan(2);
    });

    it('has the sun below the horizon at midnight', () => {
        expect(sunPosition(at(0), 51.5, 0).altitude).toBeLessThan(0);
    });
});

describe('getKeyframes()', () => {
    it('orders times of day and merges repeated frames', () => {
        const times = [
            {time: 0.75, frame: 1}, {time: 0.25, frame: 0},
            {time: 0.5, frame: 0},
        ];
        expect(getKeyframes({kind: 'h24', times}, at(0), null))
            .toEqual([{time: 0.25, frame: 0}, {time: 0.75, frame: 1}]);
    });

    it('uses an idealized day without a location', () => {
        const metadata = parseMetadata(xmp('solar', 'solar'), 2);
        expect(getKeyframes(metadata, at(0), null).map(k => k.frame))
            .toEqual([0, 1]);
    });

    it('places positions at the times the sun is there', () => {
        const metadata = parseMetadata(xmp('solar', 'solar'), 2);
        const location = {latitude: 51.5, longitude: 0};
        const [night, day] = getKeyframes(metadata, at(0), location);
        expect(night.frame).toBe(0);
        expect(night.time).toBeLessThan(0.1);
        // 45° altitude, due south: around noon
        expect(day.frame).toBe(1);
        expect(day.time).toBeCloseTo(0.5, 1);
    });
});

describe('schedule()', () => {
    const keyframes = [{time: 0.25, frame: 0}, {time: 0.75, frame: 1}];

    it('holds a frame until the next one', () => {
        expect(schedule(keyframes, new Date(2026, 5, 21, 12))).toEqual(
            {from: 0, to: 0, progress: 0, nextUpdate: 6 * 3600});
    });

    it('never blends, and changes at the next one', () => {
        expect(schedule(keyframes, new Date(2026, 5, 21, 17, 59, 59))).toEqual(
            {from: 0, to: 0, progress: 0, nextUpdate: 1});
        expect(schedule(keyframes, new Date(2026, 5, 21, 18))).toEqual(
            {from: 1, to: 1, progress: 0, nextUpdate: 12 * 3600});
    });

    it('carries the last frame over midnight', () => {
        expect(schedule(keyframes, at(0)).from).toBe(1);
    });

    it('never asks to be called again for a single frame too soon', () => {
        expect(schedule([{time: 0, frame: 3}], at(12)))
            .toEqual({from: 3, to: 3, progress: 0, nextUpdate: 3600});
    });

    it('always shows frames of the day, and moves on', () => {
        for (let minute = 0; minute < 24 * 60; minute++) {
            const s = schedule(keyframes, at(0, minute));
            expect([0, 1]).toContain(s.from);
            expect([0, 1]).toContain(s.to);
            expect(s.progress).toBeGreaterThanOrEqual(0);
            expect(s.progress).toBeLessThanOrEqual(1);
            expect(s.nextUpdate).toBeGreaterThanOrEqual(1);
        }
    });
});

describe('an even day', () => {
    // n pictures at uneven times of the morning, numbered backwards
    const metadata = n => ({
        kind: 'h24',
        times: Array.from({length: n}, (_, i) =>
            ({time: ((n - 1 - i) / n) ** 2 / 2, frame: i})),
    });
    const keyframes = n => getKeyframes(metadata(n), at(0), null);
    const time = (h, m = 0, s = 0) => new Date(2026, 5, 21, h, m, s);

    it('gives 96 pictures a quarter hour each, in the order of their times', () => {
        const day = keyframes(96);
        expect(day.map(k => k.frame))
            .toEqual(Array.from({length: 96}, (_, i) => 95 - i));
        expect(day.map(k => k.time))
            .toEqual(Array.from({length: 96}, (_, i) => i / 96));
    });

    it('changes on the quarter hour, without a blend', () => {
        const day = keyframes(96);
        expect(schedule(day, time(0))).toEqual(
            {from: 95, to: 95, progress: 0, nextUpdate: 900});
        expect(schedule(day, time(0, 14, 59))).toEqual(
            {from: 95, to: 95, progress: 0, nextUpdate: 1});
        expect(schedule(day, time(0, 15)).from).toBe(94);
        expect(schedule(day, time(23, 59, 59))).toEqual(
            {from: 0, to: 0, progress: 0, nextUpdate: 1});
    });

    it('gives 24 pictures an hour each', () => {
        const day = keyframes(24);
        for (let hour = 0; hour < 24; hour++) {
            expect(schedule(day, time(hour, 30))).toEqual(
                {from: 23 - hour, to: 23 - hour, progress: 0, nextUpdate: 1800});
        }
    });

    it('keeps every picture at its own time at the other pace', () => {
        const own = getKeyframes(metadata(96), at(0), null, 'own-times');
        const times = metadata(96).times.map(t => t.time).sort((a, b) => a - b);
        own.forEach(({time: t}, i) => expect(t).toBeCloseTo(times[i], 9));
        expect(own.map(k => k.frame))
            .toEqual(Array.from({length: 96}, (_, i) => 95 - i));
        expect(getKeyframes(metadata(96), at(0), null, 'even'))
            .toEqual(keyframes(96));
    });

    it('leaves other files their own times', () => {
        // too few, not a divisor of the day, a picture listed twice
        const repeated = metadata(48);
        repeated.times[0].frame = 2;
        for (const other of [metadata(16), metadata(50), repeated]) {
            const kept = getKeyframes(other, at(0), null).map(k => k.time);
            const own = other.times.map(t => t.time).sort((a, b) => a - b);
            kept.forEach((t, i) => expect(t).toBeCloseTo(own[i], 9));
        }
    });
});
