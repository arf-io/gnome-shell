/*
 * gnome-shell-dynamic-wallpaper: reads dynamic (multi-image) HEIC wallpapers
 * for gnome-shell, out of the compositor process.
 *
 *   gnome-shell-dynamic-wallpaper info FILE
 *       prints a JSON object: {"frames": N, "primary": I, "width": W,
 *       "height": H, "xmp": "..."} where frames are the top-level images in
 *       libheif's order (the order the apple_desktop metadata indexes),
 *       primary the index of the primary image, and xmp the XMP packet
 *       attached to the primary image ("" if none).
 *
 *   gnome-shell-dynamic-wallpaper decode FILE INDEX WIDTH HEIGHT OUT.png
 *       decodes frame INDEX, scales it down (keeping its aspect ratio) so that
 *       it still covers WIDTH x HEIGHT, and writes it as PNG to OUT.png
 *       (atomically).
 *
 * Copyright 2026 arch-mac contributors
 * SPDX-License-Identifier: GPL-2.0-or-later
 */

#include "config.h"

#include <cairo.h>
#include <errno.h>
#include <glib.h>
#include <gio/gio.h>
#include <glib/gstdio.h>
#include <libheif/heif.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* Some real dynamic wallpapers have over 1000 items (tiles) per file */
#define MAX_ITEMS 20000
#define MAX_CHILDREN_PER_BOX 10000
#define MAX_XMP_SIZE (1024 * 1024)

static struct heif_context *
open_file (const char  *path,
           GError     **error)
{
  struct heif_context *ctx = heif_context_alloc ();
  struct heif_security_limits *limits;
  struct heif_error err;

  limits = heif_context_get_security_limits (ctx);
  if (limits)
    {
      if (limits->max_items < MAX_ITEMS)
        limits->max_items = MAX_ITEMS;
      if (limits->max_children_per_box < MAX_CHILDREN_PER_BOX)
        limits->max_children_per_box = MAX_CHILDREN_PER_BOX;
    }

  err = heif_context_read_from_file (ctx, path, NULL);
  if (err.code != heif_error_Ok)
    {
      g_set_error (error, G_IO_ERROR, G_IO_ERROR_INVALID_DATA,
                   "%s: %s", path, err.message);
      heif_context_free (ctx);
      return NULL;
    }

  return ctx;
}

static void
print_json_string (GString    *out,
                   const char *data,
                   size_t      len)
{
  size_t i;

  g_string_append_c (out, '"');
  for (i = 0; i < len; i++)
    {
      unsigned char c = data[i];

      if (c == '"' || c == '\\')
        g_string_append_printf (out, "\\%c", c);
      else if (c < 0x20)
        g_string_append_printf (out, "\\u%04x", c);
      else
        g_string_append_c (out, c);
    }
  g_string_append_c (out, '"');
}

static char *
get_xmp (struct heif_image_handle *handle,
         size_t                   *len)
{
  heif_item_id ids[16];
  int n, i;

  n = heif_image_handle_get_list_of_metadata_block_IDs (handle, "mime",
                                                         ids, G_N_ELEMENTS (ids));
  for (i = 0; i < n; i++)
    {
      const char *content_type =
        heif_image_handle_get_metadata_content_type (handle, ids[i]);
      size_t size;
      char *data;

      if (g_strcmp0 (content_type, "application/rdf+xml") != 0)
        continue;

      size = heif_image_handle_get_metadata_size (handle, ids[i]);
      if (size == 0 || size > MAX_XMP_SIZE)
        continue;

      data = g_malloc (size);
      if (heif_image_handle_get_metadata (handle, ids[i], data).code != heif_error_Ok)
        {
          g_free (data);
          continue;
        }

      *len = size;
      return data;
    }

  *len = 0;
  return NULL;
}

static int
do_info (const char *path)
{
  g_autoptr (GError) error = NULL;
  g_autoptr (GString) out = g_string_new (NULL);
  g_autofree heif_item_id *ids = NULL;
  g_autofree char *xmp = NULL;
  struct heif_context *ctx;
  struct heif_image_handle *primary = NULL;
  heif_item_id primary_id;
  size_t xmp_len = 0;
  int n_frames, primary_index = 0, i;

  ctx = open_file (path, &error);
  if (!ctx)
    {
      g_printerr ("%s\n", error->message);
      return 1;
    }

  n_frames = heif_context_get_number_of_top_level_images (ctx);
  ids = g_new0 (heif_item_id, MAX (n_frames, 1));
  heif_context_get_list_of_top_level_image_IDs (ctx, ids, n_frames);

  if (heif_context_get_primary_image_ID (ctx, &primary_id).code != heif_error_Ok ||
      heif_context_get_primary_image_handle (ctx, &primary).code != heif_error_Ok)
    {
      g_printerr ("%s: no primary image\n", path);
      heif_context_free (ctx);
      return 1;
    }

  for (i = 0; i < n_frames; i++)
    {
      if (ids[i] == primary_id)
        primary_index = i;
    }

  xmp = get_xmp (primary, &xmp_len);

  g_string_append_printf (out,
                          "{\"frames\": %d, \"primary\": %d, "
                          "\"width\": %d, \"height\": %d, \"xmp\": ",
                          n_frames, primary_index,
                          heif_image_handle_get_width (primary),
                          heif_image_handle_get_height (primary));
  print_json_string (out, xmp ? xmp : "", xmp_len);
  g_string_append (out, "}\n");
  fputs (out->str, stdout);

  heif_image_handle_release (primary);
  heif_context_free (ctx);
  return 0;
}

static int
do_decode (const char *path,
           int         index,
           int         width,
           int         height,
           const char *out_path)
{
  g_autoptr (GError) error = NULL;
  g_autofree heif_item_id *ids = NULL;
  g_autofree char *tmp_path = NULL;
  struct heif_context *ctx;
  struct heif_image_handle *handle = NULL;
  struct heif_image *image = NULL;
  struct heif_error err;
  cairo_surface_t *surface, *scaled;
  const uint8_t *plane;
  uint8_t *dest;
  size_t stride;
  int n_frames, img_width, img_height, dest_stride, x, y;
  int out_width, out_height;
  double scale;
  cairo_t *cr;
  cairo_status_t status;

  ctx = open_file (path, &error);
  if (!ctx)
    {
      g_printerr ("%s\n", error->message);
      return 1;
    }

  n_frames = heif_context_get_number_of_top_level_images (ctx);
  if (index < 0 || index >= n_frames)
    {
      g_printerr ("%s: no frame %d (%d frames)\n", path, index, n_frames);
      heif_context_free (ctx);
      return 1;
    }

  ids = g_new0 (heif_item_id, n_frames);
  heif_context_get_list_of_top_level_image_IDs (ctx, ids, n_frames);

  err = heif_context_get_image_handle (ctx, ids[index], &handle);
  if (err.code == heif_error_Ok)
    err = heif_decode_image (handle, &image, heif_colorspace_RGB,
                             heif_chroma_interleaved_RGB, NULL);
  if (err.code != heif_error_Ok)
    {
      g_printerr ("%s: frame %d: %s\n", path, index, err.message);
      if (handle)
        heif_image_handle_release (handle);
      heif_context_free (ctx);
      return 1;
    }

  img_width = heif_image_get_width (image, heif_channel_interleaved);
  img_height = heif_image_get_height (image, heif_channel_interleaved);
  plane = heif_image_get_plane_readonly2 (image, heif_channel_interleaved, &stride);

  surface = cairo_image_surface_create (CAIRO_FORMAT_RGB24, img_width, img_height);
  dest = cairo_image_surface_get_data (surface);
  dest_stride = cairo_image_surface_get_stride (surface);
  for (y = 0; y < img_height; y++)
    {
      const uint8_t *src_row = plane + (size_t) y * stride;
      uint32_t *dest_row = (uint32_t *) (dest + (size_t) y * dest_stride);

      for (x = 0; x < img_width; x++)
        {
          dest_row[x] = 0xff000000u |
                        (uint32_t) src_row[3 * x] << 16 |
                        (uint32_t) src_row[3 * x + 1] << 8 |
                        (uint32_t) src_row[3 * x + 2];
        }
    }
  cairo_surface_mark_dirty (surface);

  heif_image_release (image);
  heif_image_handle_release (handle);
  heif_context_free (ctx);

  /* Cover width x height; never scale up */
  scale = MAX ((double) width / img_width, (double) height / img_height);
  if (scale < 1.0 && width > 0 && height > 0)
    {
      out_width = MAX (1, (int) (img_width * scale + 0.5));
      out_height = MAX (1, (int) (img_height * scale + 0.5));
      scaled = cairo_image_surface_create (CAIRO_FORMAT_RGB24, out_width, out_height);
      cr = cairo_create (scaled);
      cairo_scale (cr, (double) out_width / img_width, (double) out_height / img_height);
      cairo_set_source_surface (cr, surface, 0, 0);
      cairo_pattern_set_filter (cairo_get_source (cr), CAIRO_FILTER_GOOD);
      cairo_paint (cr);
      cairo_destroy (cr);
      cairo_surface_destroy (surface);
      surface = scaled;
    }

  tmp_path = g_strdup_printf ("%s.%d.tmp", out_path, (int) getpid ());
  status = cairo_surface_write_to_png (surface, tmp_path);
  cairo_surface_destroy (surface);
  if (status != CAIRO_STATUS_SUCCESS || g_rename (tmp_path, out_path) != 0)
    {
      g_printerr ("%s: cannot write: %s\n", out_path,
                  status != CAIRO_STATUS_SUCCESS ? cairo_status_to_string (status)
                                                 : g_strerror (errno));
      g_unlink (tmp_path);
      return 1;
    }

  return 0;
}

int
main (int    argc,
      char **argv)
{
  int ret = 2;

  heif_init (NULL);

  if (argc == 3 && strcmp (argv[1], "info") == 0)
    ret = do_info (argv[2]);
  else if (argc == 7 && strcmp (argv[1], "decode") == 0)
    ret = do_decode (argv[2], atoi (argv[3]), atoi (argv[4]), atoi (argv[5]), argv[6]);
  else
    g_printerr ("Usage: %s info FILE\n"
                "       %s decode FILE INDEX WIDTH HEIGHT OUT.png\n",
                argv[0], argv[0]);

  heif_deinit ();
  return ret;
}
