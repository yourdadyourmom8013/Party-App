# Shared Live TV data (Boy Band 2.0.0)

This folder stores `config.json` (mode 0600) containing Justin's M3U Editor playlist link
and stream limit setting for the private `stream` container.

- Never exposed on any public port or Tailscale Funnel.
- Never sent to phones or logged.
- Live HLS video segments are NOT written here; they live only in RAM (`/tmp/eyes-hls` tmpfs)
  and are deleted automatically when watching stops or after 60 seconds idle.
