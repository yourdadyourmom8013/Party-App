# hooks/ (Live TV Helper)

Umbrel's **Update** button re-copies only `docker-compose.yml`, `umbrel-app.yml` and this `hooks/` folder
from the app store. So the app keeps its code here, in `hooks/livetv-files/`, and the compose file mounts it
read-only into the containers. That way an Update really delivers new code.

- `livetv-files/app/`    the Python programs (api, supervisor, guide refresh, search, health checks)
- `livetv-files/site/`   the web pages (guide, Ask, favorites, status, settings)
- `livetv-files/nginx/`  the web server settings (which door can reach what)

There are no hook scripts here (no files named pre-start, post-install, etc.), so nothing runs on the
Umbrel itself during install or update. App data is in `data/` and is never touched by an update.
