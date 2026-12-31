"""Dependency-free, non-destructive static package and API-scope checks."""
import json
from pathlib import Path
import re
import subprocess
import tempfile

base = Path(__file__).resolve().parents[1]
assets = base / 'cockpit'
manifest = json.loads((assets / 'manifest.json').read_text())
assert manifest['tools']['jellyfin']['path'] == 'index.html'
assert manifest['tools']['jellyfin']['label'] == 'Jellyfin'
assert 'api_key = "REPLACE_' in (base / 'config.example.toml').read_text()
html = (assets / 'index.html').read_text()
app = (assets / 'jellyfin.js').read_text()
model = (assets / 'jellyfin-model.js').read_text()
css = (assets / 'jellyfin.css').read_text()
for filename in ('jellyfin.css', 'jellyfin.js', 'jellyfin-model.js', 'jellyfin-health.js', 'jellyfin-logs.js', 'jellyfin-bans.js', 'jellyfin-config.js'):
    assert filename in html
for view in ('service', 'source', 'health-summary', 'health-checks', 'health-issues', 'playing', 'users', 'geoip-note',
             'played', 'played-by', 'added',
             'movies', 'series', 'episodes', 'albums', 'tracks', 'connection',
             'server-meta', 'users-count', 'library-note', 'action-feedback'):
    assert f'id="{view}"' in html, view
runtime_app = re.sub(r'/\*.*?\*/|//[^\n]*', '', app, flags=re.DOTALL)
for forbidden in ('fetch(', 'XMLHttpRequest', '.post(', '.put(',
                  'state.api.delete(', 'localStorage', 'sessionStorage', 'eval(', 'innerHTML',
                  'api_key=', 'api_key: "'):
    assert forbidden not in runtime_app, forbidden
assert 'cockpit.spawn([' in app and app.count('cockpit.spawn(') == 6
assert '["/usr/bin/stat", "-c", "%u:%g %a"' in app
# The service is only looked up; Cockpit's own page manages it.
assert '["/usr/bin/systemctl", "show", SERVICE,' in app and app.count('systemctl') == 1
assert 'cockpit.jump(`/system/services#/${SERVICE}`' in app
# Cockpit ignores any other spelling of this key, and the minimum version with it.
assert json.loads((base / 'cockpit/manifest.json').read_text())['requires'] == {'cockpit': '300'}
# Text is shown in full: nothing is cut off, so no tooltip repeats it.
assert not re.search(r'\.title = |\btitle=', app + (base / 'cockpit/index.html').read_text())
assert 'ellipsis' not in ''.join(path.read_text() for path in (base / 'cockpit').glob('*.css'))
# Country lookups stay on this server and need no privilege.
assert '[v6 ? "/usr/bin/geoiplookup6" : "/usr/bin/geoiplookup"' in app and app.count('superuser:') == 4
assert 'cockpit.http(' in app and 'cockpit.file(' in app
assert '/etc/cockpit/cockpit-jellyfin.toml' in app
assert 'superuser: "require"' in app and '...state.config.connection' in app
assert '"X-Emby-Token"' not in app
assert 'MediaBrowser Client="Cockpit", Device="Cockpit", DeviceId="cockpit-jellyfin", Version="1.0", Token="${state.config.api_key}"' in app
assert 'headers: {Authorization: authorization}' in app
assert 'getJSON("/System/Info", {}, {probe: true})' in app
assert 'state.api.get(' in app
# Cockpit sets no time limit: every request goes through the one place that does.
assert runtime_app.count('http.get(') == 2 and runtime_app.count('http.request(') == 1 and runtime_app.count('ask(() => http.') == 3
assert 'state.api.request({method: "DELETE", path: "/Devices", params: {id}, body: ""})' in app
# Cockpit loads the page at login, for the warning in its menu. Until it is opened, grep hands over the address, never the key.
assert manifest['preload'] == ['index']
pattern = json.loads(re.search(r'const ADDRESS = (".*");', app)[1])
assert '["/usr/bin/grep", "-oE", ADDRESS, CONFIG], {superuser: "require"' in app
with tempfile.NamedTemporaryFile('w', suffix='.toml') as file:
    file.write('# url = "old"\n[server] # key: SECRET\n  url = "https://example.com"\nallow_insecure_connections=true\nallow_untrusted_certificates = false\n'
               'url_key = "SECRET"\n\n[authentication]\napi_key = "SECRET"\n#api_key = "SECRET"\n\tapi_key="SECRET url = x"\n[display]\nrecent_limit = 5\n')
    file.flush()
    given = subprocess.run(['/usr/bin/grep', '-oE', pattern, file.name], capture_output=True, text=True, check=True).stdout
assert given.split('\n') == ['[server]', '  url = "https://example.com"', 'allow_insecure_connections=true', 'allow_untrusted_certificates = false',
                             '[authentication]', '[display]', ''], given
# The only two write operations, and the restart asks first.
assert 'state.api.request({method: "POST", path: "/System/Restart", body: ""})' in app
assert app.count('state.api.request(') == 2 and app.count('method: "') == 2
assert 'if (!state.api || state.restart !== "ask") return;' in app
assert 'window.confirm(' not in app and 'confirm(' not in app
assert 'state.pendingDevices.has(id)' in app
# Items omit DateCreated by default; without it, added media would be filtered out.
assert 'fields: "DateCreated,ChildCount"' in app
assert 'Promise.allSettled' in app
assert 'entry.quality' in app and 'const button = disconnectButton(entry)' in app
assert 'function connectedDevices(user)' in app and 'disconnectButton(s) || dash()' in app
assert 'LastPlayedDate' in model and 'nowPlaying' in model
assert 'counts.AlbumCount' in app and 'counts.SongCount' in app
assert 'textContent' in app and '.replaceChildren' in app
assert html.index('table-sort.js') < html.index('src="jellyfin.js"')
for key in ('name', 'activity'):
    assert f'id="users-sort-{key}" aria-sort="none"><button type="button">' in html, key
assert html.index('base.css') < html.index('jellyfin.css')
assert '<div class="sticky-page-head">' in html
assert 'id="refresh"' in html.split('<div class="sticky-page-head">',1)[1].split('</header>',1)[0]
assert '.sticky-page-head{position:sticky;top:0;' in (assets / 'base.css').read_text()
assert ':root.pf-theme-dark' in (assets / 'base.css').read_text() and "style-src 'self'" in html
assert "script-src 'self'" in html
assert html.index('jellyfin-model.js') < html.index('jellyfin-health.js') < html.index('jellyfin-logs.js') < html.index('src="jellyfin.js"')
# fail2ban is only read: these are the two commands, and nothing bans or unbans.
assert re.findall(r'\["/usr/bin/fail2ban-client"[^\]]*\]', app) == [
    '["/usr/bin/fail2ban-client", "get", jail, "banip", "--with-time"]', '["/usr/bin/fail2ban-client", "banned"]']
assert app.count('fail2ban-client') == 2
assert '<section class="panel" id="signins-panel" aria-labelledby="signins-title" hidden>' in html
# Logs come only through Jellyfin's API: no file on this machine is read for them.
logs = (assets / 'jellyfin-logs.js').read_text()
assert 'cockpit.' not in logs and 'fetch(' not in logs
assert 'state.api.get("/System/Logs/Log", {name: file.name}, {limit: LOG_LIMIT})' in app and 'getJSON("/System/Logs")' in app
assert 'Copyright (c) 2026 Jellyfin-Transcoding-Diag contributors' in logs and 'Permission is hereby granted' in logs
assert '.library-lists{display:grid;grid-template-columns:repeat(auto-fit,' in css
base_css = (assets / 'base.css').read_text()
assert '.metric-row .metric-cell>span{font-size:12px;' in base_css
assert '.metric-row .metric-cell>strong{font-size:20px;' in base_css
assert 'td{font-size:13px}' in base_css
assert 'footer{font-size:12px;' in base_css
assert '.stat-card.metric-row{display:grid;' in base_css and '.metric-cell+.metric-cell{' in base_css
assert '.panel-head{display:flex;' in base_css
from html.parser import HTMLParser
class Layout(HTMLParser):
    def __init__(self):
        super().__init__(); self.panels = []; self.current = None; self.members = {}
    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'section':
            assert self.current is None and 'panel' in attrs.get('class', '').split()
            self.current = attrs['aria-labelledby']; self.panels.append(self.current)
            self.members[self.current] = []
        if self.current and 'id' in attrs:
            self.members[self.current].append(attrs['id'])
    def handle_endtag(self, tag):
        if tag == 'section': self.current = None
layout = Layout(); layout.feed(html)
assert layout.panels == ['health-title', 'playing-title', 'errors-title', 'users-title', 'signins-title', 'library-title']
# The period is stated once, under the title, and not repeated in the boxes.
assert 'Database, HTTP and sign-in errors cover the past 24 hours. The other checks show the current state.' in html
assert '24h' not in (assets / 'jellyfin-health.js').read_text()
assert all(i in layout.members['errors-title'] for i in ('errors', 'errors-summary', 'errors-range'))
assert all(i in layout.members['playing-title'] for i in ('playing', 'playing-count'))
assert all(i in layout.members['library-title'] for i in ('movies', 'series', 'episodes', 'albums', 'tracks', 'played', 'added'))
assert all(i in layout.members['users-title'] for i in ('users','users-count'))
assert 'user-count' not in html and 'user-count' not in app
assert 'class="stat-card metric-row metric-row--three inventory"' in html and html.count('class="metric-cell"') == 3
assert '.metric-row--three{--metric-columns:3}' in base_css
assert '.console-section' not in css
assert 'class="stats"' not in html and 'class="bottom-row"' not in html
print('Jellyfin checks passed: panels, the two write operations, configured connections.')
