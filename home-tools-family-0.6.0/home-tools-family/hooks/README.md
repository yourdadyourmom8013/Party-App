# hooks/ (Family app)

Umbrel's **Update** button re-copies only `docker-compose.yml`, `umbrel-app.yml` and this `hooks/` folder
from the app store. So the Family app keeps its code here, in `hooks/family-files/`, and the compose file
mounts it read-only into the containers. That way an Update really delivers new code.

- `family-files/app/`    the Python programs (api, supervisor, watchdog, caretaker)
- `family-files/site/`   the web pages (app, sign-in page, owner page, status page style)
- `family-files/nginx/`  the web server settings (who can reach what)

There are no hook scripts here (no files named pre-start, post-install, etc.), so nothing runs on the
Umbrel itself during install or update. Family data is in `data/` and is never touched by an update.
