// Runs the live wallpaper helper from the build directory, where the tests
// have it, instead of the installed one

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio.Resource.load(GLib.getenv('LIVE_WALLPAPER_HELPER_RESOURCE'))._register();
const {main} = await import('resource:///org/gnome/Shell/LiveWallpaper/js/main.js');
await main(['org.gnome.Shell.LiveWallpaper']);
