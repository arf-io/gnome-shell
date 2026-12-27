// arch-mac: with org.arch-mac.look accent-mode 'look' the highlight turns through the hues, on the
// clock the whole desktop shares (/usr/share/arch-mac-look). With any other mode, without that
// schema, or after any error, the colour is GNOME's own.
//
// Setting the colour restyles the whole stage, so it is done only for something that can be seen:
// while the Shell shows interface of its own (the overview, or anything that holds a modal grab) the
// colour is set as that appears and then steps; once before a banner or an on-screen display; and
// not at all otherwise. The Shell measures what a step costs it and slows down when that is too much.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from './main.js';

const SCHEMA = 'org.arch-mac.look';
const KEYS = ['accent-mode', 'accent-lightness', 'accent-chroma', 'accent-step-ms',
    'accent-on-battery', 'turn-seconds', 'direction', 'start-hue', 'clock-anchor',
    'chroma-scale', 'lightness-scale'];
const PART_KEYS = ['rate', 'hue-offset', 'chroma-scale', 'lightness-scale'];
// a step that causes no frame is the restyle alone
const FRAME_WAIT_MS = 500;

/** The clock running, or null where the look is not installed. */
export async function start() {
    const source = Gio.SettingsSchemaSource.get_default();
    const schema = source?.lookup(SCHEMA, true);
    const partSchema = source?.lookup(`${SCHEMA}.accent`, true);
    // a key that is missing would end the Shell, not raise
    if (!schema || !partSchema || !KEYS.every(k => schema.has_key(k)) ||
        !PART_KEYS.every(k => partSchema.has_key(k)))
        return null;

    const dir = GLib.getenv('ARCH_MAC_LOOK_DIR') ?? '/usr/share/arch-mac-look';
    const load = name => import(GLib.filename_to_uri(`${dir}/${name}`, null));
    const [clock, accent] = await Promise.all([load('clock.js'), load('accent.js')]);
    return new AccentClock(clock, accent);
}

class AccentClock {
    constructor(clock, accent) {
        this._clock = clock;
        this._accent = accent;
        this._pacer = new accent.Pacer();
        this._context = St.ThemeContext.get_for_stage(global.stage);
        this._settings = new Gio.Settings({schema_id: SCHEMA});
        this._part = new Gio.Settings({schema_id: `${SCHEMA}.accent`});
        this._boot = '';
        try {
            const [, bytes] = GLib.file_get_contents('/proc/sys/kernel/random/boot_id');
            this._boot = new TextDecoder().decode(bytes).trim();
        } catch {
            // the anchor of this boot then does not count; the clock still runs
        }
        this._timer = 0;
        this._frame = null;
        this._state = 'off';
        this._onBattery = false;
        this._watching = false;
        this._failed = false;
        this._colour = null;        // the one set, or null where the colour is GNOME's
        this._paintedAt = 0;        // the instant whose colour it is
        this._shown = false;        // the Shell's own interface has had its colour
        this._due = false;          // the timer asks for a step
        this._repaint = false;      // the settings changed
        this._steps = 0;
        this._catchUps = 0;

        const changed = () => {
            this._pacer.reset();
            this._repaint = true;
            this._sync();
        };
        this._settings.connect('changed', changed);
        this._part.connect('changed', changed);
        for (const signal of ['showing', 'shown', 'hidden'])
            Main.overview.connect(signal, () => this.interfaceChanged());
        this._sync();
    }

    /** The overview or a modal grab came or went. */
    interfaceChanged() {
        if (this._state !== 'off')
            this._sync();
    }

    /** A banner or an on-screen display is about to show. Both can carry the highlight. */
    catchUp() {
        if (this._failed || this._state === 'off' || this._locked() || this._shellShows())
            return;
        try {
            const look = this._look();
            const now = GLib.get_monotonic_time();
            const stepStart = t => this._accent.stepStart(t, look.stepMs);
            const stale = this._colour === null ||
                !look.still && stepStart(now) > stepStart(this._paintedAt);
            if (stale && this._paint(this._accent.stepStart(now, look.presentMs)))
                this._catchUps++;
            this._report();
        } catch (e) {
            this._fail(e);
        }
    }

    // A dialog, a menu and a switcher hold a modal grab; so does the lock screen, which is not ours.
    _shellShows() {
        return Main.overview.visible || Main.modalCount > 0;
    }

    _locked() {
        return Main.sessionMode.isLocked || Main.screenShield?.locked || Main.screenShield?.active ||
            (Main.actionMode & (Shell.ActionMode.LOCK_SCREEN | Shell.ActionMode.UNLOCK_SCREEN)) !== 0;
    }

    _look() {
        const s = this._settings;
        const battery = s.get_string('accent-on-battery');
        const still = this._power.power_saver_enabled ||
            St.Settings.get().reduced_motion === St.ReducedMotion.REDUCE ||
            !this._interface.get_boolean('enable-animations') ||
            this._onBattery && battery === 'freeze' ||
            s.get_uint('turn-seconds') === 0 || this._part.get_double('rate') === 0;
        const step = backoffMs => this._accent.stepFor({
            chosenMs: s.get_uint('accent-step-ms'),
            onBattery: this._onBattery,
            batteryMode: battery,
            backoffMs,
        });
        // presentMs: the step the clock has; stepMs: the one the Shell keeps itself to
        return {still, presentMs: step(0), stepMs: step(this._pacer.backoffMs)};
    }

    // What can stop the steps or slow them. Only watched once the mode was 'look'.
    _watch() {
        if (this._watching)
            return;
        this._watching = true;

        const sync = () => this._sync();
        Main.sessionMode.connect('updated', sync);
        Main.screenShield?.connect('active-changed', sync);
        Main.screenShield?.connect('locked-changed', sync);
        this._interface = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._interface.connect('changed::enable-animations', sync);
        St.Settings.get().connect('notify::reduced-motion', sync);
        this._power = Gio.PowerProfileMonitor.dup_default();
        this._power.connect('notify::power-saver-enabled', sync);

        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM,
            Gio.DBusProxyFlags.DO_NOT_AUTO_START, null,
            'org.freedesktop.UPower', '/org/freedesktop/UPower', 'org.freedesktop.UPower', null,
            (o, res) => {
                try {
                    const upower = Gio.DBusProxy.new_for_bus_finish(res);
                    const read = () => {
                        const on = upower.get_cached_property('OnBattery')?.unpack() ?? false;
                        if (on !== this._onBattery) {
                            this._onBattery = on;
                            this._sync();
                        }
                    };
                    upower.connect('g-properties-changed', read);
                    upower.connect('notify::g-name-owner', read);
                    this._upower = upower;
                    read();
                } catch (e) {
                    console.debug(`arch-mac accent: no UPower: ${e.message}`);
                }
            });
    }

    _sync() {
        if (this._failed)
            return;
        try {
            this._run();
        } catch (e) {
            this._fail(e);
        }
    }

    _fail(e) {
        this._failed = true;
        logError(e, 'arch-mac accent: GNOME\'s own colour stays');
        this._stopTimer();
        this._forgetFrame();
        this._context.set_accent_color(null);
    }

    _stopTimer() {
        if (this._timer)
            GLib.source_remove(this._timer);
        this._timer = 0;
    }

    _run() {
        this._stopTimer();
        const due = this._due;
        this._due = false;

        if (this._settings.get_string('accent-mode') !== 'look') {
            this._forgetFrame();
            const was = this._state;
            if (this._colour !== null) {
                this._context.set_accent_color(null);
                this._colour = null;
            }
            this._shown = false;
            this._state = 'off';
            if (was !== 'off' || this._watching)
                this._report();
            return;
        }
        this._watch();

        // no one sees it: the colour stays as it is until someone does
        if (this._locked()) {
            this._stand('waiting: the screen is locked or off');
            return;
        }
        if (!this._shellShows()) {
            this._stand('waiting: nothing of the Shell is on screen');
            return;
        }

        const look = this._look();
        const now = GLib.get_monotonic_time();
        const appears = !this._shown;
        const repaint = this._repaint;
        this._shown = true;
        this._repaint = false;

        // on the way in, the colour the clock has now: before the frame that first shows it
        if (appears || repaint || this._colour === null) {
            if (!look.still || this._colour === null || repaint) {
                if (this._paint(this._accent.stepStart(now, look.presentMs)) && appears)
                    this._catchUps++;
            }
        }

        if (look.still || this._pacer.noSteps) {
            this._state = look.still ? 'holding the colour' : 'one colour each time it shows';
            this._report();
            return;
        }
        this._state = 'turning';

        const stepStart = this._accent.stepStart(now, look.stepMs);
        if (due && !appears && !repaint && stepStart > this._paintedAt &&
            this._paint(stepStart, look.stepMs))
            this._steps++;

        const next = stepStart + look.stepMs * 1000;
        this._timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            Math.ceil((next - now) / 1000) + 1, () => {
                this._timer = 0;
                this._due = true;
                this._sync();
                return GLib.SOURCE_REMOVE;
            });
        GLib.Source.set_name_by_id(this._timer, '[arch-mac] accent step');
        this._report();
    }

    _stand(state) {
        this._shown = false;
        this._state = state;
        this._report();
    }

    _colourAt(t) {
        const s = this._settings, part = this._part;
        const hue = this._clock.hueMillidegrees({
            part: 'accent',
            rate: part.get_double('rate'),
            startHue: s.get_double('start-hue'),
            hueOffset: part.get_double('hue-offset'),
            t,
            turnSeconds: s.get_uint('turn-seconds'),
            direction: s.get_string('direction'),
            anchor: s.get_value('clock-anchor').deepUnpack(),
            boot: this._boot,
        }) / 1000;
        const value = (key, scale, range) => this._accent.scaled(s.get_double(key),
            s.get_double(scale), part.get_double(scale), range);
        return this._accent.hex(
            value('accent-lightness', 'lightness-scale', this._accent.LIGHTNESS),
            value('accent-chroma', 'chroma-scale', this._accent.CHROMA), hue);
    }

    // Sets the colour of instant t and says whether that changed it. With measuredStepMs, a step of
    // that length, it also measures the cost: the call, which restyles every widget before it
    // returns, and the stage's next update, which lays out and paints what changed. The wait for
    // that frame is idle time and is not counted. A colour set as something appears is not measured:
    // that frame costs what the appearing costs.
    _paint(t, measuredStepMs = 0) {
        const colour = this._colourAt(t);
        this._forgetFrame();

        const before = GLib.get_monotonic_time();
        if (!this._context.set_accent_color(colour)) {
            this._colour = colour;
            this._paintedAt = t;
            return false;
        }
        const restyle = GLib.get_monotonic_time() - before;
        this._colour = colour;
        this._paintedAt = t;
        // while the Shell starts, everything is built at once
        if (!measuredStepMs || Main.layoutManager._startingUp)
            return true;

        const frame = {ids: [], wait: 0, started: 0};
        this._frame = frame;
        const done = update => {
            this._forgetFrame();
            if (this._pacer.add((restyle + update) / 1000, measuredStepMs))
                this._sync();
            else
                this._report();
        };
        frame.ids.push(global.stage.connect('before-update', () => {
            frame.started ||= GLib.get_monotonic_time();
        }));
        frame.ids.push(global.stage.connect('after-update', () => {
            if (frame.started)
                done(GLib.get_monotonic_time() - frame.started);
        }));
        frame.wait = GLib.timeout_add(GLib.PRIORITY_DEFAULT, FRAME_WAIT_MS, () => {
            frame.wait = 0;
            done(0);
            return GLib.SOURCE_REMOVE;
        });
        return true;
    }

    _forgetFrame() {
        const frame = this._frame;
        if (!frame)
            return;
        this._frame = null;
        frame.ids.forEach(id => global.stage.disconnect(id));
        if (frame.wait)
            GLib.source_remove(frame.wait);
    }

    // For `arch-mac-look accent`. In memory, not in GSettings, which would wake every program.
    _report() {
        const dir = `${GLib.get_user_runtime_dir()}/arch-mac-look`;
        const chosen = this._settings.get_uint('accent-step-ms');
        const said = {
            boot: this._boot,
            state: this._state,
            step_ms: this._accent.stepFor({
                chosenMs: chosen,
                onBattery: this._onBattery,
                batteryMode: this._settings.get_string('accent-on-battery'),
                backoffMs: this._pacer.backoffMs,
            }),
            chosen_step_ms: chosen,
            median_ms: this._pacer.medianMs,
            steps: this._steps,
            catch_ups: this._catchUps,
            colour: this._colour,
        };
        try {
            GLib.mkdir_with_parents(dir, 0o700);
            GLib.file_set_contents(`${dir}/shell-accent.json`, JSON.stringify(said));
        } catch (e) {
            console.debug(`arch-mac accent: ${e.message}`);
        }
    }
}
