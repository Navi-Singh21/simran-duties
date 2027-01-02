// Takes the place of Apps Script: same requests and replies, with the data in Firestore.
export function createStore(fs, db, auth) {
  const { doc, collection, getDoc, getDocs, query, where, documentId, writeBatch,
    FieldPath, deleteField, serverTimestamp, Timestamp } = fs;

  const uk = (opts, d = new Date()) => d.toLocaleString('en-CA', Object.assign({ timeZone: 'Europe/London' }, opts));
  const today = () => uk({ year: 'numeric', month: '2-digit', day: '2-digit' });
  const nowSlot = () => { const [h, m] = uk({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).split(':').map(Number); return Math.floor((h * 60 + m) / 30) * 30; };
  const past = (d, m) => d < today() || (d === today() && m < nowSlot());
  const plus = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
  const fmt = m => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');

  const fail = m => { throw new Error(m); };
  const clean = v => String(v || '').replace(/[^\d+]/g, '').replace(/^00/, '+').replace(/^0/, '+44').replace(/^44/, '+44').replace(/^\+440/, '+44');
  const phone = v => { const p = clean(v); return /^\+\d{10,15}$/.test(p) ? p : fail('Enter a valid phone number.'); };
  const person = v => { const n = String(v || '').replace(/\s+/g, ' ').trim().slice(0, 60); return !n || /^[=+\-@]/.test(n) ? fail('Enter a valid name.') : n; };
  const newId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);

  // Writes are collected and sent in groups of up to 400
  async function commit(ops) {
    for (let i = 0; i < ops.length; i += 400) {
      const b = writeBatch(db);
      ops.slice(i, i + 400).forEach(op => op(b));
      try { await b.commit(); } finally { cache = {}; }
    }
  }
  const dayRef = d => doc(db, 'days', d);
  // Adds slots for one person: list = [{date, hour}]
  const addOps = (key, name, list, series) => {
    const by = {};
    list.forEach(x => { (by[x.date] = by[x.date] || {})[x.hour] = series; });
    return Object.entries(by).map(([d, h]) => b => b.set(dayRef(d), { p: { [key]: { n: name, h } } }, { merge: true }));
  };
  // Removes slots: list = [{date, hour, key}]
  const removeOps = list => {
    const by = {};
    list.forEach(x => { (by[x.date] = by[x.date] || []).push(x); });
    return Object.entries(by).map(([d, xs]) => b => {
      const args = xs.flatMap(x => [new FieldPath('p', x.key, 'h', String(x.hour)), deleteField()]);
      b.update(dayRef(d), ...args);
    });
  };

  // Plain one-off requests (no live connection). A copy is reused for 20 seconds, and cleared after any change.
  let cache = {}, isAdminCache = {};
  function stop() { cache = {}; isAdminCache = {}; }
  const limit = p => new Promise((ok, no) => {
    const t = setTimeout(() => no(new Error('The connection is slow. Please try again.')), 15000);
    p.then(v => { clearTimeout(t); ok(v); }, e => { clearTimeout(t); no(e); });
  });
  function fetchOnce(key, get) {
    const hit = cache[key];
    if (hit && Date.now() - hit.at < 20000) return hit.p;
    const entry = cache[key] = { at: Date.now(), p: limit(get()) };
    entry.p.catch(() => { if (cache[key] === entry) delete cache[key]; });
    return entry.p;
  }
  async function watch() {
    const from = plus(today(), -1);
    const s = await fetchOnce('days', () => getDocs(query(collection(db, 'days'), where(documentId(), '>=', from))));
    return { from, days: new Map(s.docs.map(d => [d.id, d.data().p || {}])) };
  }
  const rowsOf = (date, p) => Object.entries(p).flatMap(([key, v]) =>
    Object.entries(v.h || {}).map(([h, series]) => ({ date, hour: Number(h), key, name: v.n, series })));
  async function comingRows() { const { days } = await watch(); return [...days].flatMap(([d, p]) => rowsOf(d, p)); }
  async function allRows() { const s = await getDocs(collection(db, 'days')); return s.docs.flatMap(d => rowsOf(d.id, d.data().p || {})); }
  async function dayRows(date) {
    const w = await watch();
    if (date >= w.from) return rowsOf(date, w.days.get(date) || {});
    const s = await getDoc(dayRef(date));
    return s.exists() ? rowsOf(date, s.data().p || {}) : [];
  }

  let adminNumber = null;
  async function whatsappNumber() {
    if (adminNumber === null) {
      const s = await getDoc(doc(db, 'config', 'public'));
      adminNumber = s.exists() ? String(s.data().whatsapp || '').replace(/\D/g, '') : '';
    }
    return adminNumber;
  }
  const waLink = (n, text) => n ? 'https://wa.me/' + n + '?text=' + encodeURIComponent(text) : '';

  // A failed log entry must never undo or hide a booking that worked
  function audit(action, who, whom, detail) {
    const note = e => console.warn('Audit entry not saved', e);
    try {
      const b = writeBatch(db);
      b.set(doc(collection(db, 'audit')), { at: serverTimestamp(), action, who: who || '', whom: whom || '', detail: detail || '' });
      b.commit().catch(note);
    } catch (e) { note(e); }
  }
  let cleaned = false;
  async function cleanAudit() {
    if (cleaned) return; cleaned = true;
    const old = await getDocs(query(collection(db, 'audit'), where('at', '<', Timestamp.fromMillis(Date.now() - 365 * 86400000))));
    await commit(old.docs.map(d => b => b.delete(d.ref)));
  }

  async function run(q) {
    if (q.a === 'contact') return waLink(await whatsappNumber(), 'Waheguru Ji, I need help with Simran Duties.');
    const user = auth.currentUser;
    if (!user) fail('Please log in again.');
    if (q.a !== 'view' && typeof navigator !== 'undefined' && navigator.onLine === false) fail('You are offline. Please check your connection.');
    const email = String(user.email || '').toLowerCase();
    if (!(email in isAdminCache)) isAdminCache[email] = (await limit(getDoc(doc(db, 'admins', email)))).exists();
    // An admin has their own member screen; admin powers apply only on the Admin screen
    const isAdm = isAdminCache[email], admin = isAdm && q.admin === true;
    const userRef = doc(db, 'users', user.uid);
    const readMe = async () => { const s = await fetchOnce('me:' + user.uid, () => getDoc(userRef)); return s.exists() ? s.data() : null; };
    let me = admin ? null : await readMe();
    // Names for the rota PDF: admin only
    if (q.a === 'rota') {
      if (!admin) fail('Only the admin can create the rota.');
      const s = await limit(getDocs(query(collection(db, 'days'), where(documentId(), '>=', q.from), where(documentId(), '<=', q.to))));
      return s.docs.flatMap(d => rowsOf(d.id, d.data().p || {})).sort((a, b) => a.name.localeCompare(b.name));
    }
    const who = () => admin ? email : me.code;

    if (!admin && q.a === 'join' && !me) {
      if (q.consent !== true) fail('Please tick to agree to the privacy notice.');
      const name = person(q.name), ph = phone(q.phone);
      const code = 'M-' + newId().slice(0, 8).toUpperCase();
      try {
        await commit([
          b => b.set(userRef, { name, phone: ph, email, status: 'Pending', joined: today(), consent: 'Agreed ' + today(), code }),
          b => b.set(doc(db, 'phones', ph), { uid: user.uid })
        ]);
      } catch (e) {
        if (e.code === 'permission-denied') fail('Could not join. This phone number may already be registered. Please contact the admin.');
        throw e;
      }
      me = await readMe();
      await audit('joined and agreed to privacy notice', me.code, me.code, '');
    }
    if (q.a === 'deleteMe' && me) {
      const code = me.code;
      await audit('deleted own data', code, code, '');
      if (me.status === 'Approved') {
        const own = (await allRows()).filter(r => r.key === user.uid);
        await commit([...new Set(own.map(r => r.date))].map(d => b => b.update(dayRef(d), new FieldPath('p', user.uid), deleteField())));
      }
      await commit([b => b.delete(doc(db, 'phones', me.phone)), b => b.delete(userRef)]);
      stop();
      return { status: 'deleted' };
    }
    if (q.a === 'updateMe' && me) {
      const name = person(q.name), ph = phone(q.phone);
      const ops = [b => b.update(userRef, { name, phone: ph })];
      if (ph !== me.phone) ops.push(b => b.set(doc(db, 'phones', ph), { uid: user.uid }), b => b.delete(doc(db, 'phones', me.phone)));
      if (name !== me.name && me.status === 'Approved') {
        const dates = [...new Set((await comingRows()).filter(r => r.key === user.uid).map(r => r.date))];
        dates.forEach(d => ops.push(b => b.update(dayRef(d), new FieldPath('p', user.uid, 'n'), name)));
      }
      try { await commit(ops); }
      catch (e) {
        if (e.code === 'permission-denied') fail('Could not save. This phone number may already be registered. Please contact the admin.');
        throw e;
      }
      me = Object.assign({}, me, { name, phone: ph });
      await audit('updated profile', me.code, me.code, '');
    }
    // Admins do not have to wait for approval of their own profile
    if (!admin && isAdm && me && me.status !== 'Approved') {
      await commit([b => b.update(userRef, { status: 'Approved' })]);
      me = Object.assign({}, me, { status: 'Approved' });
    }
    if (!admin && !me) return { status: 'new' };
    if (!admin && me.status !== 'Approved') return { status: 'pending' };

    const date = /^\d{4}-\d{2}-\d{2}$/.test(q.date) ? q.date : today();
    const out = {};
    const slot = () => { if (!Number.isInteger(q.hour) || q.hour < 0 || q.hour > 1410 || q.hour % 30) fail('Choose a time slot.'); };

    let members = [], extra = {};
    // Fetch everything the screen needs at the same time, not one after another
    if (admin) {
      const [u, p] = await Promise.all([fetchOnce('users', () => getDocs(collection(db, 'users'))), fetchOnce('private', () => getDocs(collection(db, 'private'))), watch(), whatsappNumber()]);
      members = u.docs.map(d => Object.assign({ uid: d.id }, d.data()));
      p.docs.forEach(d => { extra[d.id] = d.data().phone; });
      cleanAudit().catch(() => {});
    } else await Promise.all([watch(), whatsappNumber()]);
    const phoneOf = key => (members.find(m => m.uid === key) || {}).phone || extra[key] || '';
    // Someone the admin adds: link to a member by phone, otherwise recognise by phone or name
    function adminPerson(name, ph) {
      const m = ph && members.find(x => x.phone === ph);
      if (m) return { key: m.uid, name: m.name, ops: [] };
      const key = 'x_' + (ph || name.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-'));
      if (ph) extra[key] = ph; // so this reply shows the number too
      return { key, name, ops: ph ? [b => b.set(doc(db, 'private', key), { phone: ph })] : [] };
    }

    if (q.a === 'book' && me) {
      slot();
      if (past(date, q.hour)) fail('That time has passed.');
      if (date > plus(today(), 92)) fail('You can only book up to 3 months ahead.');
      if ((await dayRows(date)).some(r => r.hour === q.hour && r.key === user.uid)) fail('You have already booked this slot.');
      await commit(addOps(user.uid, me.name, [{ date, hour: q.hour }], ''));
      await audit('booked', me.code, me.code, date + ' ' + fmt(q.hour));
      out.whatsapp = waLink(await whatsappNumber(), 'Waheguru Ji. ' + me.name + ' has taken the Simran duty on ' + date + ' at ' + fmt(q.hour) + ' UK time.');
    }
    // Change the time of one booking, on the same date
    if (q.a === 'move' && me) {
      slot();
      if (!Number.isInteger(q.to) || q.to < 0 || q.to > 1410 || q.to % 30 || q.to === q.hour) fail('Choose a different time.');
      const own = (await dayRows(date)).filter(r => r.key === user.uid);
      const old = own.find(r => r.hour === q.hour);
      if (!old) fail('That slot is not yours.');
      if (past(date, q.hour) || past(date, q.to)) fail('That time has passed.');
      if (own.some(r => r.hour === q.to)) fail('You have already booked that time.');
      await commit([b => b.update(dayRef(date), new FieldPath('p', user.uid, 'h', String(q.hour)), deleteField(),
        new FieldPath('p', user.uid, 'h', String(q.to)), old.series)]);
      await audit('changed time', me.code, me.code, date + ' ' + fmt(q.hour) + ' to ' + fmt(q.to));
    }
    if (q.a === 'unbook' && me && q.all === true) {
      const coming = (await comingRows()).filter(r => r.series && r.series === q.series && r.key === user.uid && !past(r.date, r.hour));
      if (!coming.length) fail('No coming duty found to cancel.');
      await commit(removeOps(coming));
      await audit('unbooked all coming dates of a repeat', me.code, me.code, coming.length + ' slots');
    }
    if (q.a === 'unbook' && me && q.all !== true) {
      slot();
      if (!(await dayRows(date)).some(r => r.hour === q.hour && r.key === user.uid)) fail('That slot is not yours.');
      if (past(date, q.hour)) fail('That time has passed.');
      await commit(removeOps([{ date, hour: q.hour, key: user.uid }]));
      await audit('unbooked', me.code, me.code, date + ' ' + fmt(q.hour));
    }
    if (q.a === 'repeat' && (me || admin)) {
      const p = me ? { key: user.uid, name: me.name, ops: [] } : adminPerson(person(q.name), q.phone ? phone(q.phone) : '');
      const ints = (a, max) => Array.isArray(a) ? [...new Set(a)].filter(x => Number.isInteger(x) && x >= 0 && x <= max).sort((x, y) => x - y) : [];
      const weekday = d => (new Date(d + 'T00:00:00Z').getUTCDay() + 6) % 7;
      const weekly = q.type === 'week';
      const days = weekly ? ints(q.days, 6) : [0, 1, 2, 3, 4, 5, 6];
      const hours = ints(q.hours, 1410).filter(m => m % 30 === 0);
      const last = plus(today(), 92), count = Number(q.count), max = weekly ? 13 : 90;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(q.start) || q.start < today() || q.start > last) fail('You can only book up to 3 months ahead. Choose an earlier start date.');
      if (!Number.isInteger(count) || count < 1 || count > max) fail('Choose a valid number of ' + (weekly ? 'weeks' : 'days') + '.');
      if (!days.length || !hours.length) fail('Choose at least one day and time.');
      const begin = weekly ? plus(q.start, -weekday(q.start)) : q.start;
      const booked = new Set((await comingRows()).filter(r => r.key === p.key).map(r => r.date + ' ' + r.hour));
      const free = [], clash = [];
      let cut = false; // some of the dates asked for are beyond the 3 months
      for (let i = 0; i < count * (weekly ? 7 : 1); i++) {
        const d = plus(begin, i);
        if (d < q.start || (weekly && !days.includes(weekday(d)))) continue;
        if (d > last) { cut = true; continue; }
        hours.forEach(m => { if (!past(d, m)) (booked.has(d + ' ' + m) ? clash : free).push({ date: d, hour: m }); });
      }
      const total = free.length + clash.length;
      if (total > 1000) fail('That is ' + total + ' slots. The limit is 1,000, so choose fewer days or times.');
      out.preview = { free, taken: clash, cut, last };
      if (q.confirm === true) {
        if (!free.length) fail(me ? 'You have already booked these times.' : 'This person is already booked at these times.');
        await commit(p.ops.concat(addOps(p.key, p.name, free, newId())));
        await audit(me ? 'booked repeat' : 'admin booked repeat', who(), me ? me.code : '', free.length + ' slots from ' + free[0].date + ' to ' + free[free.length - 1].date);
        out.booked = free; out.skipped = clash;
        if (me) out.whatsapp = waLink(await whatsappNumber(), 'Waheguru Ji. ' + me.name + ' has booked ' + free.length + ' repeat Simran duties from ' + free[0].date + ' to ' + free[free.length - 1].date + '.');
      }
    }
    if (q.a === 'set' && admin) {
      slot();
      if (q.name) {
        const p = adminPerson(person(q.name), q.phone ? phone(q.phone) : '');
        await commit(p.ops.concat(addOps(p.key, p.name, [{ date, hour: q.hour }], '')));
        await audit('admin set slot', email, '', date + ' ' + fmt(q.hour));
      }
    }
    if (q.a === 'adminFree' && admin && q.all === true) {
      const coming = (await comingRows()).filter(r => r.series && r.series === q.series && !past(r.date, r.hour));
      if (!coming.length) fail('No coming duty found to cancel.');
      await commit(removeOps(coming));
      await audit('admin removed all coming dates of a repeat', email, '', coming.length + ' slots');
    }
    if (q.a === 'adminFree' && admin && q.all !== true) {
      slot();
      const ph = q.phone ? phone(q.phone) : '';
      const hit = (await dayRows(date)).find(r => r.hour === q.hour && (ph ? phoneOf(r.key) === ph : !phoneOf(r.key) && r.name === q.name));
      if (!hit) fail('That booking was not found.');
      await commit(removeOps([hit]));
      await audit('admin removed a booking', email, '', date + ' ' + fmt(q.hour));
    }
    if ((q.a === 'approve' || q.a === 'remove') && admin) {
      const m = members.find(x => x.uid === q.uid);
      if (!m) fail('Member not found.');
      if (q.a === 'approve') {
        await commit([b => b.update(doc(db, 'users', m.uid), { status: 'Approved' })]);
        m.status = 'Approved';
        await audit('admin approved member', email, m.code, '');
      } else {
        const theirs = (await comingRows()).filter(r => r.key === m.uid && r.date >= today());
        await commit(removeOps(theirs).concat(b => b.delete(doc(db, 'users', m.uid)), b => b.delete(doc(db, 'phones', m.phone))));
        members = members.filter(x => x.uid !== m.uid);
        await audit('admin removed member', email, m.code, '');
      }
    }

    // The same reply the page already understands
    const coming = await comingRows();
    const onDate = await dayRows(date);
    const t = today(), nowS = nowSlot();
    out.date = date; out.today = t;
    out.slots = onDate.filter(r => admin || !past(date, r.hour)).sort((a, b) => a.name.localeCompare(b.name))
      .map(r => ({ hour: r.hour, name: r.name, phone: admin ? phoneOf(r.key) : '', series: admin ? r.series : '', own: !admin && r.key === user.uid }));
    const key = (d, m) => d + ' ' + String(m).padStart(4, '0');
    const sorted = coming.slice().sort((a, b) => key(a.date, a.hour).localeCompare(key(b.date, b.hour)));
    const at = (d, h) => sorted.find(r => r.date === d && r.hour === h);
    out.now = at(t, nowS) || null;
    out.next = sorted.find(r => key(r.date, r.hour) > key(t, nowS)) || null;
    let nd = t, nm = nowS + 30;
    if (nm >= 1440) { nm = 0; nd = plus(nd, 1); }
    out.nextSlot = { date: nd, hour: nm, name: (at(nd, nm) || {}).name || '' };
    out.nowSlot = { date: t, hour: nowS, name: (at(t, nowS) || {}).name || '' };
    out.counts = {};
    sorted.filter(r => admin || !past(r.date, r.hour)).forEach(r => { out.counts[r.date] = (out.counts[r.date] || 0) + 1; });
    if (me) {
      out.me = { name: me.name, phone: me.phone, email };
      out.mine = sorted.filter(r => r.key === user.uid && !past(r.date, r.hour)).map(r => ({ date: r.date, hour: r.hour, series: r.series }));
    }
    out.status = 'ok'; out.admin = admin; out.canAdmin = isAdm;
    if (isAdm && !admin) {
      const u = await fetchOnce('users', () => getDocs(collection(db, 'users')));
      out.waiting = u.docs.filter(d => d.data().status !== 'Approved').length;
    }
    if (admin) out.members = members.map(u => ({ uid: u.uid, email: u.email, name: u.name, phone: u.phone, status: u.status }));
    return out;
  }
  return { run, stop };
}
