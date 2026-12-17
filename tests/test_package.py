"""Dependency-free, non-destructive static package and API-scope checks."""
import json
from pathlib import Path
import re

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
for filename in ('jellyfin.css', 'jellyfin.js', 'jellyfin-model.js', 'jellyfin-config.js'):
    assert filename in html
for view in ('playing', 'activity', 'users', 'activity-all', 'activity-played', 'activity-added',
             'played-overall', 'activity-played-scope', 'activity-played-controls',
             'movies', 'series', 'episodes', 'albums', 'tracks', 'connection',
             'server-meta', 'users-count', 'activity-note', 'action-feedback'):
    assert f'id="{view}"' in html, view
runtime_app = re.sub(r'/\*.*?\*/|//[^\n]*', '', app, flags=re.DOTALL)
for forbidden in ('fetch(', 'XMLHttpRequest', '.post(', '.put(',
                  'state.api.delete(', 'localStorage', 'sessionStorage', 'eval(', 'innerHTML',
                  'api_key=', 'api_key: "'):
    assert forbidden not in runtime_app, forbidden
assert 'cockpit.spawn([' in app and app.count('cockpit.spawn(') == 1
assert '["/usr/bin/stat", "-c", "%u:%g %a"' in app
assert 'cockpit.http(' in app and 'cockpit.file(' in app
assert '/etc/cockpit/jellyfin.toml' in app
assert 'superuser: "require"' in app and '...state.config.connection' in app
assert '"X-Emby-Token"' not in app
assert 'MediaBrowser Client="Cockpit", Device="NAS", DeviceId="nas-jellyfin", Version="1.0", Token="${state.config.api_key}"' in app
assert 'headers: {Authorization: authorization}' in app
assert 'getJSON("/System/Info")' in app
assert 'state.api.get(' in app
assert 'state.api.request({method: "DELETE", path: "/Devices", params: {id}, body: ""})' in app
assert app.count('method: "DELETE"') == 1
assert 'window.confirm(' not in app and 'confirm(' not in app
assert 'state.pendingDevices.has(id)' in app
assert re.search(r'getJSON\("/Items",\s*\{\s*userId:', app)
# /Items/Latest omits DateCreated by default; without it, Added events are filtered out.
assert re.search(r'getJSON\("/Items/Latest",\s*\{[^}]*fields:\s*"DateCreated"', app)
assert 'Promise.allSettled' in app
assert '$("activity-played-scope").replaceChildren(overall, ...choices)' in app
assert 'M.playedRows(state.users, state.perUser, overallLimit(), selected)' in app
assert 'const limit = 5' in app
assert 'sort((a, b) => b.stamp - a.stamp).slice(0, limit)' in app
assert 'state.selectedUser = id' in app and 'state.selectedUser = null' in app
assert 'state.activityFilter = mode' in app
assert 'renderActivity()' in app and 'renderUsers()' in app
assert 'entry.quality' in app and 'const button = disconnectButton(entry)' in app
assert 'const byDevice = new Map()' in app and 'wrapper.append(disconnectButton(session))' in app
assert 'LastPlayedDate' in model and 'nowPlaying' in model
assert 'counts.AlbumCount' in app and 'counts.SongCount' in app
assert 'textContent' in app and '.replaceChildren' in app
assert html.index('table-sort.js') < html.index('src="jellyfin.js"')
for key in ('name', 'status', 'seen'):
    assert f'id="users-sort-{key}" aria-sort="none"><button type="button">' in html, key
assert html.index('base.css') < html.index('jellyfin.css')
assert '<div class="sticky-page-head">' in html
assert 'id="refresh"' in html.split('<div class="sticky-page-head">',1)[1].split('</header>',1)[0]
assert '.sticky-page-head{position:sticky;top:0;' in (assets / 'base.css').read_text()
assert ':root.pf-theme-dark' in (assets / 'base.css').read_text() and "style-src 'self'" in html
assert "script-src 'self'" in html
assert '.activity-body{height:265px;' in css
assert '.activity-list{flex:1;min-height:0;overflow:hidden}' in css
assert '.activity-row{height:50px;' in css
assert '.activity-head{display:grid;grid-template-columns:minmax(0,1fr) auto;grid-template-rows:auto 40px;' in css
assert 'grid-row:2;min-width:0;display:flex;align-items:center;justify-content:flex-start;' in css
assert '.activity-played-controls #activity-played-scope{margin-left:auto;flex:0 0 auto}' in css
base_css = (assets / 'base.css').read_text()
assert '.scope-control button{font-size:12px;padding:6px 12px;border:0;background:transparent;border-radius:6px}' in base_css
assert '.metric-row .metric-cell>span{font-size:12px;' in base_css
assert '.metric-row .metric-cell>strong{font-size:20px;' in base_css
assert 'td{font-size:13px}' in base_css
assert 'footer{font-size:12px;' in base_css
assert '.stat-card.metric-row{display:grid;' in base_css and '.metric-cell+.metric-cell{' in base_css
assert '.panel-head{display:flex;' in base_css
assert 'class="scope-control activity-type-controls"' in html
assert 'class="scope-control" role="group" aria-label="Played by"' in html
# Both menus are right-aligned heading rows; the fixed-height body always hosts five entries.
assert html.index('id="activity-played-controls"') < html.index('class="activity-body"') < html.index('id="activity"')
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
assert layout.panels == ['playing-title', 'library-title', 'users-title']
assert all(i in layout.members['playing-title'] for i in ('playing', 'playing-count'))
assert all(i in layout.members['library-title'] for i in ('movies','series','episodes','albums','tracks','activity','activity-played-scope'))
assert layout.members['library-title'].index('tracks') < layout.members['library-title'].index('activity')
assert all(i in layout.members['users-title'] for i in ('users','users-count'))
assert 'user-count' not in html and 'user-count' not in app
assert 'class="stat-card metric-row metric-row--three inventory"' in html and html.count('class="metric-cell"') == 3
assert '.metric-row--three{--metric-columns:3}' in base_css
assert '.console-section' not in css
assert 'class="stats"' not in html and 'class="bottom-row"' not in html
assert 'id="added"' not in html and 'id="played"' not in html
print('Jellyfin checks passed: panels, fixed-height media activity, device revocation, configured connections.')
