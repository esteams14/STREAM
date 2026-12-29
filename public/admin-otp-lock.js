(function () {
  var card = document.getElementById('otpLockCard');
  if (!card) return;
  var $ = function (id) { return document.getElementById(id); };
  var base = '/api/admin/otp-lock';
  var when = function (t) { return t ? new Date(t).toLocaleString() : 'Never'; };
  function call(path, method, body) {
    return fetch(base + path, { method: method || 'GET', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || 'Request failed.'); return d; }); });
  }
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; }
  function button(label, fn, danger) {
    var b = el('button', 'ad-modal-btn ' + (danger ? 'danger' : 'ghost'), label);
    b.type = 'button'; b.style.cssText = 'flex:0 0 auto;padding:7px 12px;font-size:.74rem';
    b.addEventListener('click', function () { b.disabled = true; Promise.resolve(fn()).catch(function (e) { showToast(e.message); }).then(function () { b.disabled = false; }); });
    return b;
  }
  function row(title, sub, actions) {
    var r = el('div', 'ad-row'), info = el('div', 'ad-row-info'), acts = el('div', 'ad-row-actions');
    r.style.flexWrap = 'wrap';
    info.style.minWidth = '180px';
    info.appendChild(el('div', 'ad-row-name', title));
    var s = el('div', 'ad-row-email', sub); s.style.whiteSpace = 'pre-line'; info.appendChild(s);
    actions.forEach(function (a) { acts.appendChild(a); });
    acts.style.flexWrap = 'wrap';
    r.appendChild(info); r.appendChild(acts); return r;
  }
  function detail(e) {
    return 'User: ' + e.username + '\nWhatsApp: ' + (e.userNumber || 'unknown') + '\nServer: ' + e.serverName + (e.serverId ? ' (' + e.serverId + ')' : '') +
      '\nTarget: ' + e.target + '\nAction: ' + e.action + '\nResult: ' + e.result + '\nTime: ' + when(e.at);
  }
  function show(title, events) {
    $('otpEventTitle').textContent = title;
    var body = $('otpEventBody'); body.textContent = '';
    if (!events.length) body.appendChild(el('div', 'ad-empty', 'No activity yet.'));
    events.forEach(function (e) { var d = el('div', 'ad-modal-sub', detail(e)); d.style.whiteSpace = 'pre-line'; body.appendChild(d); });
    $('otpEventOverlay').classList.add('show');
  }
  function fill(id, rows, empty) {
    var box = $(id); box.textContent = '';
    if (!rows.length) box.appendChild(el('div', 'ad-empty', empty));
    rows.forEach(function (r) { box.appendChild(r); });
  }
  function load() {
    return call('').then(function (d) {
      var s = d.stats;
      $('otpStats').textContent = 'Blocked attempts: ' + s.total + ' · Unique users: ' + s.users + ' · Most recent: ' + when(s.lastAt) + (s.lastTarget ? ' on ' + s.lastTarget : '');
      fill('otpList', d.numbers.map(function (n) {
        var path = '/numbers/' + n.number;
        return row(n.number, (n.active ? 'ACTIVE' : 'INACTIVE') + ' · Added ' + when(n.createdAt) + '\nBlocked: ' + (n.blockedCount || 0) + ' · Last: ' + when(n.lastAttemptAt), [
          button(n.active ? 'Disable' : 'Enable', function () { return call(path + '/toggle', 'POST', { active: !n.active }).then(load); }),
          button('History', function () { return call(path + '/history').then(function (h) { show(n.number, h.events); }); }),
          button('Remove', function () {
            return askConfirm('Remove protected number?', n.number + ' will no longer be protected.').then(function (ok) { if (ok) return call(path, 'DELETE').then(load); });
          }, true)
        ]);
      }), 'No protected numbers yet.');
      fill('otpEvents', d.events.map(function (e) {
        return row(e.target + (e.adminTarget ? '' : ' (user entry)'), e.username + ' · ' + e.serverName + ' · ' + when(e.at), [button('Details', function () { show('Security event', [e]); })]);
      }), 'No attempts recorded.');
      fill('otpUserList', d.userNumbers.map(function (n) {
        return row(n.number, (n.active ? 'ACTIVE' : 'INACTIVE') + ' · Account ' + n.uid, [button('Remove', function () {
          return askConfirm('Remove user entry?', n.number + ' will be removed from that user’s list.').then(function (ok) { if (ok) return call('/user-numbers/' + n.number, 'DELETE').then(load); });
        }, true)]);
      }), 'No user entries.');
    }).catch(function (e) { $('otpStats').textContent = e.message; });
  }
  $('otpAddBtn').addEventListener('click', function () {
    var input = $('otpNumber'), btn = this; btn.disabled = true;
    call('/numbers', 'POST', { number: input.value }).then(function () { input.value = ''; showToast('Number protected.'); return load(); })
      .catch(function (e) { showToast(e.message); }).then(function () { btn.disabled = false; });
  });
  $('otpRefresh').addEventListener('click', load);
  $('otpEventClose').addEventListener('click', function () { $('otpEventOverlay').classList.remove('show'); });
  // Loaded only when the section is on screen, so opening the dashboard costs no extra reads.
  var seen = new IntersectionObserver(function (entries) { if (entries[0].isIntersecting) { seen.disconnect(); load(); } });
  seen.observe(card);
  var id = new URLSearchParams(location.search).get('otpEvent');
  if (id) call('/events/' + encodeURIComponent(id)).then(function (d) { show('OTP SECURITY ALERT', [d.event]); }).catch(function (e) { showToast(e.message); });
})();
