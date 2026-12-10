import { useEffect, useState, useCallback, useRef } from 'react'
import QRCode from 'qrcode'
import { supabase } from './supabase'

/* ---------- utilidades ---------- */
const store = {
  get: (k) => { try { return JSON.parse(localStorage.getItem(k)) } catch { return null } },
  set: (k, v) => localStorage.setItem(k, JSON.stringify(v)),
  del: (k) => localStorage.removeItem(k),
}
const base = () => window.location.origin + window.location.pathname
const joinUrl = (code) => `${base()}#/q/${code}`
const fmtMin = (s) => {
  const m = Math.max(1, Math.round(s / 60))
  return m < 60 ? `~${m} min` : `~${Math.floor(m / 60)} h ${m % 60} min`
}
const pad = (n) => String(n).padStart(3, '0')

/* Vibración + pitido + notificación del sistema */
const isIOS = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const canVibrate = !isIOS && 'vibrate' in navigator
const canNotify = 'Notification' in window && 'serviceWorker' in navigator
const vibrateOn = () => store.get('turnoya:vibrate') !== false

// El audio en celulares solo funciona si se "desbloquea" con un toque del usuario
let audioCtx = null
function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)()
    if (audioCtx.state === 'suspended') audioCtx.resume()
    const o = audioCtx.createOscillator(); const g = audioCtx.createGain()
    g.gain.value = 0.0001; o.connect(g); g.connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + 0.05)
  } catch { /* sin audio */ }
}
function beep(times) {
  if (!audioCtx) return
  try {
    if (audioCtx.state === 'suspended') audioCtx.resume()
    times.forEach((t) => {
      const o = audioCtx.createOscillator(); const g = audioCtx.createGain()
      o.frequency.value = 880; o.connect(g); g.connect(audioCtx.destination)
      g.gain.setValueAtTime(0.35, audioCtx.currentTime + t); g.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + t + 0.22)
      o.start(audioCtx.currentTime + t); o.stop(audioCtx.currentTime + t + 0.22)
    })
  } catch { /* sin audio */ }
}

// Registrar el service worker (necesario para notificaciones con vibración en Android)
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {})

const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))])

// Devuelve un texto con el resultado, para diagnosticar en el celular
async function systemNotify(title, body, pattern) {
  if (!('Notification' in window)) return '❌ Este navegador no tiene notificaciones (¿lo abriste dentro de WhatsApp/Instagram? Ábrelo en Chrome)'
  if (!('serviceWorker' in navigator)) return '❌ Este navegador no soporta service workers'
  if (Notification.permission !== 'granted') return `❌ Permiso de notificaciones: ${Notification.permission === 'denied' ? 'bloqueado' : 'sin responder'}`
  const opts = { body, tag: 'turnoya', renotify: true, vibrate: vibrateOn() ? pattern : [], data: { url: window.location.href } }
  try {
    let reg = await navigator.serviceWorker.getRegistration()
    if (!reg) reg = await navigator.serviceWorker.register('/sw.js')
    reg = await withTimeout(navigator.serviceWorker.ready, 4000, 'el service worker no se activó')
    await reg.showNotification(title, opts)
    return '✅ Notificación enviada'
  } catch (e) {
    try { new Notification(title, opts); return '✅ Notificación enviada (modo simple)' } catch { /* Android no permite este modo */ }
    return `❌ ${e?.message || e}`
  }
}

function alertUser(pattern, beeps, title, body) {
  const vib = vibrateOn() && canVibrate ? navigator.vibrate(pattern) : false
  beep(beeps)
  return systemNotify(title, body, pattern).then((n) => `Vibración: ${vib ? '✅' : '❌ bloqueada por el navegador'} · Sonido: ${audioCtx?.state === 'running' ? '✅' : '❌'} · ${n}`)
}

// Activar avisos: se llama desde un toque del usuario (requisito de los navegadores)
async function enableAlerts() {
  unlockAudio()
  if (canVibrate) navigator.vibrate([200, 100, 200])
  let perm = 'Notification' in window ? Notification.permission : 'unsupported'
  if (perm === 'default') perm = await Notification.requestPermission()
  return perm
}

// Mantener la pantalla encendida mientras esperas
function useWakeLock(active) {
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return
    let lock = null
    const req = async () => { try { if (document.visibilityState === 'visible') lock = await navigator.wakeLock.request('screen') } catch { /* no disponible */ } }
    req()
    document.addEventListener('visibilitychange', req)
    return () => { document.removeEventListener('visibilitychange', req); lock?.release?.() }
  }, [active])
}

function useRoute() {
  const [hash, setHash] = useState(window.location.hash)
  useEffect(() => {
    const on = () => setHash(window.location.hash)
    window.addEventListener('hashchange', on)
    return () => window.removeEventListener('hashchange', on)
  }, [])
  const [, view, code] = hash.replace(/^#/, '').split('?')[0].split('/')
  return { view: view || 'home', code: (code || '').toUpperCase() }
}
const go = (path) => { window.location.hash = path }

/* Datos de una fila en tiempo real */
function useQueue(code) {
  const [queue, setQueue] = useState(null)
  const [tickets, setTickets] = useState([])
  const [error, setError] = useState(null)

  const loadTickets = useCallback(async (qid) => {
    const { data } = await supabase.from('tickets').select('*')
      .eq('queue_id', qid).in('status', ['waiting', 'serving'])
      .order('number').limit(500)
    setTickets(data || [])
  }, [])

  useEffect(() => {
    if (!code) return
    let channel
    let alive = true
    ;(async () => {
      const { data, error } = await supabase.from('queues').select('*').eq('code', code).maybeSingle()
      if (!alive) return
      if (error || !data) { setError('No encontramos esa fila. Revisa el código.'); return }
      setQueue(data)
      loadTickets(data.id)
      channel = supabase.channel(`q-${data.id}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'queues', filter: `id=eq.${data.id}` },
          (p) => p.new && setQueue((q) => ({ ...q, ...p.new })))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'tickets', filter: `queue_id=eq.${data.id}` },
          () => loadTickets(data.id))
        .subscribe()
    })()
    return () => { alive = false; if (channel) supabase.removeChannel(channel) }
  }, [code, loadTickets])

  const waiting = tickets.filter((t) => t.status === 'waiting')
  const serving = tickets.find((t) => t.status === 'serving')
  return { queue, tickets, waiting, serving, error, reload: () => queue && loadTickets(queue.id) }
}

function QR({ value, size = 220 }) {
  const [src, setSrc] = useState('')
  useEffect(() => {
    QRCode.toDataURL(value, { width: size * 2, margin: 1, color: { dark: '#0b1f33', light: '#ffffff' } }).then(setSrc)
  }, [value, size])
  return src ? <img className="qr" src={src} width={size} height={size} alt={`Código QR para ${value}`} /> : null
}

function Logo({ small }) {
  return (
    <a href="#/" className={`logo ${small ? 'small' : ''}`}>
      <span className="logo-mark">T</span> Turno<b>Ya</b>
    </a>
  )
}

/* Sesión de Supabase Auth */
function useSession() {
  const [session, setSession] = useState(undefined)
  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => setSession(data.session))
    const { data: sub } = supabase.auth.onAuthStateChange((_e, s) => setSession(s))
    return () => sub.subscription.unsubscribe()
  }, [])
  return session
}

function AuthForm() {
  const [mode, setMode] = useState('signup')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')

  async function submit(e) {
    e.preventDefault()
    setBusy(true); setErr('')
    const fn = mode === 'signup' ? supabase.auth.signUp : supabase.auth.signInWithPassword
    const { error } = await fn.call(supabase.auth, { email, password })
    setBusy(false)
    if (error) setErr(error.message === 'Invalid login credentials' ? 'Correo o contraseña incorrectos' : error.message)
  }

  return (
    <form className="card" onSubmit={submit}>
      <h2>🏪 Tengo un negocio</h2>
      <p>{mode === 'signup' ? 'Crea tu cuenta gratis y administra tus filas desde cualquier dispositivo.' : 'Entra para administrar tus filas.'}</p>
      <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="correo@tunegocio.com" autoComplete="email" required />
      <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Contraseña (mín. 6)" minLength={6} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} required />
      <button disabled={busy}>{busy ? 'Un momento…' : mode === 'signup' ? 'Crear cuenta' : 'Entrar'}</button>
      {err && <p className="err">{err}</p>}
      <button type="button" className="link" onClick={() => { setMode(mode === 'signup' ? 'login' : 'signup'); setErr('') }}>
        {mode === 'signup' ? '¿Ya tienes cuenta? Entra' : '¿Nuevo? Crea tu cuenta'}
      </button>
    </form>
  )
}

/* Maqueta animada del celular en la portada */
function PhoneDemo() {
  const [ahead, setAhead] = useState(4)
  useEffect(() => {
    const id = setInterval(() => setAhead((a) => (a <= -1 ? 4 : a - 1)), 2200)
    return () => clearInterval(id)
  }, [])
  const turn = ahead <= 0
  return (
    <div className="phone-wrap" aria-hidden="true"><div className="phone">
      <div className="phone-notch" />
      <div className={`phone-screen ${turn ? 'turn' : ahead <= 2 ? 'soon' : ''}`}>
        <p className="phone-place">Cevichería El Puerto</p>
        {turn ? (
          <>
            <p className="phone-label">¡Es tu turno!</p>
            <div className="phone-num">007</div>
            <p className="phone-sub">Acércate al mostrador 🙌</p>
          </>
        ) : (
          <>
            {ahead <= 2 && <p className="phone-banner">⏰ ¡Te {ahead === 1 ? 'falta 1' : 'faltan 2'}!</p>}
            <p className="phone-label">Tu número</p>
            <div className="phone-num">007</div>
            <div className="phone-stats">
              <div><b className="pop" key={ahead}>{ahead}</b><small>delante</small></div>
              <div><b>~{ahead * 2} min</b><small>espera</small></div>
            </div>
            <div className="progress"><span style={{ width: `${100 - ahead * 20}%` }} /></div>
          </>
        )}
      </div>
    </div></div>
  )
}

/* ---------- Inicio ---------- */
function Home() {
  const session = useSession()
  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [mine, setMine] = useState([])

  useEffect(() => {
    if (!session) { setMine([]); return }
    supabase.rpc('my_queues').then(({ data }) => setMine(data || []))
  }, [session])

  async function create(e) {
    e.preventDefault()
    setBusy(true); setErr('')
    const { data, error } = await supabase.rpc('create_queue', { p_name: name })
    setBusy(false)
    if (error) return setErr(error.message)
    store.set(`turnoya:admin:${data.code}`, data.admin_key)
    go(`/admin/${data.code}`)
  }

  return (
    <main className="home">
      <TopBar />
      <section className="hero">
        <div className="hero-grid">
          <div className="hero-copy">
            <p className="eyebrow">Fila virtual con QR · en tiempo real</p>
            <h1>Haz fila <span className="hl">sin hacer fila.</span></h1>
            <p className="lead">
              Escanea el QR, toma tu turno desde el celular y mira en vivo cuántas personas tienes delante.
              Te avisamos cuando te toca. Sin apps, sin registro, sin estar de pie.
            </p>
            <a className="btn cta" href="#empezar" onClick={(e) => { e.preventDefault(); document.getElementById('empezar')?.scrollIntoView({ behavior: 'smooth' }) }}>Crear mi fila gratis <span className="arrow">→</span></a>
          </div>
          <PhoneDemo />
        </div>
        <div className="steps" data-reveal>
          <div><span>1</span><b>El negocio crea su fila</b><small>Clínica, banco, cevichería, Registro Civil…</small></div>
          <div><span>2</span><b>Escaneas el QR</b><small>Tomas tu número en 2 segundos</small></div>
          <div><span>3</span><b>Te avisa cuando te toca</b><small>Posición y tiempo estimado en vivo</small></div>
        </div>
      </section>

      <section className="cards" id="empezar" data-reveal>
        {session === undefined ? <div className="card" /> : !session ? <AuthForm /> : (
          <form className="card" onSubmit={create}>
            <h2>🏪 Tu negocio</h2>
            <p className="muted small">Sesión: {session.user.email} · <a href="#/filas">Ver mis filas</a></p>
            <p>Crea una fila y obtén un QR para tus clientes.</p>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Ej: Cevichería El Puerto" maxLength={60} required />
            <button disabled={busy}>{busy ? 'Creando…' : 'Crear mi fila'}</button>
            {err && <p className="err">{err}</p>}
          </form>
        )}
        <form className="card" onSubmit={(e) => { e.preventDefault(); code.trim() && go(`/q/${code.trim().toUpperCase()}`) }}>
          <h2>🙋 Quiero un turno</h2>
          <p>Escanea el QR del local o escribe su código.</p>
          <input value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="Código (ej: K7MPQ)" maxLength={8} className="mono" required />
          <button className="alt">Entrar a la fila</button>
        </form>
      </section>

      {mine.length > 0 && (
        <section className="mine" data-reveal>
          <h3>Mis filas</h3>
          {mine.map((q) => (
            <a key={q.code} href={`#/admin/${q.code}`} className="mine-card">
              <b>{q.name}</b> <code>{q.code}</code>
              <small>{q.waiting} en espera · {q.served} atendidos</small>
            </a>
          ))}
        </section>
      )}
      <footer>Hecho en Manta 🇪🇨 con Supabase · Builder Day 2026</footer>
    </main>
  )
}

/* ---------- Cliente ---------- */
function Customer({ code }) {
  const { queue, waiting, serving, error } = useQueue(code)
  const key = `turnoya:ticket:${code}`
  const [ticket, setTicket] = useState(store.get(key))
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState(ticket ? 'waiting' : null)
  const notified = useRef(false)

  // Estado de mi turno
  useEffect(() => {
    if (!ticket || !queue) return
    const inList = [...waiting, ...(serving ? [serving] : [])].find((t) => t.id === ticket.id)
    if (inList) { setStatus(inList.status); return }
    supabase.from('tickets').select('status').eq('id', ticket.id).maybeSingle()
      .then(({ data }) => setStatus(data?.status || 'done'))
  }, [ticket, queue, waiting, serving])

  const ahead = ticket ? waiting.filter((t) => t.number < ticket.number).length : waiting.length
  const almostNotified = useRef(false)
  const [vibrate, setVibrate] = useState(vibrateOn())
  const [perm, setPerm] = useState('Notification' in window ? Notification.permission : 'unsupported')
  const [armed, setArmed] = useState(false)
  const [diag, setDiag] = useState('')
  function toggleVibrate() {
    const v = !vibrate
    setVibrate(v); store.set('turnoya:vibrate', v)
    if (v && canVibrate) navigator.vibrate(200)
  }
  async function activate() {
    setPerm(await enableAlerts()); setArmed(true)
  }
  useWakeLock(!!ticket && (status === 'waiting' || status === 'serving'))

  // Mientras sea su turno, el celular sigue vibrando cada 3 s hasta que pulse «Listo»
  useEffect(() => {
    if (status !== 'serving' || !vibrate || !canVibrate) return
    const id = setInterval(() => navigator.vibrate([400, 200, 400]), 3000)
    return () => { clearInterval(id); navigator.vibrate(0) }
  }, [status, vibrate])

  useEffect(() => {
    if (status === 'serving' && !notified.current) {
      notified.current = true
      alertUser([300, 150, 300, 150, 600], [0, 0.25, 0.5], '¡Es tu turno! 🙌', `Acércate al mostrador · ${queue?.name || ''}`)
    }
  }, [status, queue])

  // Aviso previo: faltan 2 o menos
  useEffect(() => {
    if (status === 'waiting' && ticket && ahead <= 2 && ahead > 0 && !almostNotified.current) {
      almostNotified.current = true
      alertUser([200, 100, 200], [0, 0.2], `¡Te faltan ${ahead}! ⏰`, 'Ve acercándote, ya casi es tu turno.')
    }
  }, [status, ticket, ahead])

  // Título de la pestaña con tu posición
  useEffect(() => {
    const prev = document.title
    if (ticket && status === 'waiting') document.title = `(${ahead}) Turno ${pad(ticket.number)} · TurnoYa`
    if (status === 'serving') document.title = '🔔 ¡ES TU TURNO! · TurnoYa'
    return () => { document.title = prev }
  }, [ticket, status, ahead])

  async function take(e) {
    e.preventDefault()
    unlockAudio()
    if (canVibrate) navigator.vibrate(60)
    const permP = canNotify && Notification.permission === 'default' ? Notification.requestPermission() : null
    setBusy(true)
    if (permP) permP.then((p) => { setPerm(p); setArmed(true) })
    const { data, error } = await supabase.rpc('take_ticket', { p_code: code, p_name: name })
    setBusy(false)
    if (error) return alert(error.message)
    store.set(key, data); setTicket(data); setStatus('waiting')
    notified.current = false; almostNotified.current = false
  }
  async function leave() {
    if (!confirm('¿Seguro que quieres salir de la fila?')) return
    await supabase.rpc('leave_queue', { p_ticket: ticket.id })
    store.del(key); setTicket(null); setStatus(null)
  }
  function again() { store.del(key); setTicket(null); setStatus(null) }

  if (error) return <Shell><div className="card center"><h2>😕 {error}</h2><a className="btn" href="#/">Volver</a></div></Shell>
  if (!queue) return <Shell><p className="muted center">Cargando fila…</p></Shell>

  const eta = ahead * queue.avg_seconds

  return (
    <Shell>
      <div className="queue-name">{queue.name}<code>{queue.code}</code></div>
      {!ticket ? (
        <form className="card center" onSubmit={take}>
          <p className="muted">Ahora atendiendo</p>
          <div className="now pop" key={queue.current_number}>{queue.current_number ? pad(queue.current_number) : '—'}</div>
          <p><b>{waiting.length}</b> {waiting.length === 1 ? 'persona' : 'personas'} en espera · {fmtMin(waiting.length * queue.avg_seconds)}</p>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Tu nombre (opcional)" maxLength={40} />
          <button disabled={busy} className="big">{busy ? 'Tomando turno…' : '🎟️ Tomar mi turno'}</button>
        </form>
      ) : status === 'serving' ? (
        <div className="card center your-turn">
          <p className="eyebrow">¡Es tu turno!</p>
          <div className="mine-num pop">{pad(ticket.number)}</div>
          <p>Acércate al mostrador 🙌</p>
          <button className="alt" onClick={again}>Listo</button>
        </div>
      ) : status === 'done' || status === 'skipped' ? (
        <div className="card center">
          <h2>{status === 'done' ? '✅ Ya fuiste atendido' : 'Tu turno fue cancelado'}</h2>
          <button onClick={again}>Tomar otro turno</button>
        </div>
      ) : (
        <div className={`card center ${ahead > 0 && ahead <= 2 ? 'almost' : ''}`}>
          {ahead > 0 && ahead <= 2 && <p className="almost-banner">⏰ ¡Te {ahead === 1 ? 'falta 1' : 'faltan 2'}! Ve acercándote</p>}
          <p className="muted">Tu número</p>
          <div className="mine-num pop">{pad(ticket.number)}</div>
          <div className="stats">
            <div><b>{ahead}</b><small>{ahead === 1 ? 'persona delante' : 'personas delante'}</small></div>
            <div><b>{ahead === 0 ? '¡Ya casi!' : fmtMin(eta)}</b><small>espera estimada</small></div>
            <div><b>{queue.current_number ? pad(queue.current_number) : '—'}</b><small>atendiendo</small></div>
          </div>
          <div className="progress"><span style={{ width: `${Math.max(6, 100 - ahead * 12)}%` }} /></div>
          <div className="vibe-row">
            <label className="switch">
              <input type="checkbox" checked={vibrate} onChange={toggleVibrate} />
              <span className="slider" />
              <span>📳 Vibrar cuando me toque</span>
            </label>
            <button type="button" className="link" onClick={async () => {
              unlockAudio()
              if ('Notification' in window && Notification.permission === 'default') setPerm(await Notification.requestPermission())
              setDiag('Probando…')
              setDiag(await alertUser([300, 150, 300], [0, 0.25], 'Así te avisaremos 🔔', 'Prueba de TurnoYa'))
            }}>Probar</button>
          </div>
          {diag && <p className="diag">{diag}</p>}
          {(!armed || perm === 'default') && (
            <button type="button" className="alt" onClick={activate}>🔔 Activar avisos (sonido, vibración y notificación)</button>
          )}
          <div className="alert-chips">
            <span className={armed ? 'on' : ''}>🔊 Sonido</span>
            <span className={canVibrate || perm === 'granted' ? 'on' : 'off'}>📳 Vibración</span>
            <span className={perm === 'granted' ? 'on' : 'off'}>🔔 Notificación</span>
            <span className={'wakeLock' in navigator ? 'on' : 'off'}>💡 Pantalla encendida</span>
          </div>
          <p className="muted small">
            {isIOS
              ? 'En iPhone, Safari no permite que una web haga vibrar el teléfono. Te avisaremos con sonido y la pantalla se mantendrá encendida: deja TurnoYa abierto.'
              : perm === 'denied'
                ? 'Bloqueaste las notificaciones: actívalas en los ajustes del navegador para recibir el aviso con vibración aunque bloquees el celular.'
                : 'Deja TurnoYa abierto: la pantalla se mantiene encendida y te avisamos cuando te falten 2 y cuando sea tu turno.'}
          </p>
          <button className="ghost" onClick={leave}>Salir de la fila</button>
        </div>
      )}
    </Shell>
  )
}

/* ---------- Negocio ---------- */
function Admin({ code }) {
  const params = new URLSearchParams(window.location.hash.split('?')[1] || '')
  const urlKey = params.get('k')
  const session = useSession()
  const [key, setKey] = useState(() => {
    if (urlKey) store.set(`turnoya:admin:${code}`, urlKey)
    return urlKey || store.get(`turnoya:admin:${code}`)
  })
  // Si el dueño inició sesión en otro dispositivo, recuperamos su clave
  useEffect(() => {
    if (key || !session) return
    supabase.rpc('get_admin_key', { p_code: code }).then(({ data }) => {
      if (data) { store.set(`turnoya:admin:${code}`, data); setKey(data) }
    })
  }, [key, session, code])
  const { queue, waiting, serving, error } = useQueue(code)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)

  async function next() {
    setBusy(true)
    const { error } = await supabase.rpc('call_next', { p_code: code, p_key: key })
    setBusy(false)
    if (error) alert(error.message)
  }
  async function skip(id) {
    await supabase.rpc('skip_ticket', { p_code: code, p_key: key, p_ticket: id })
  }
  function copyAdmin() {
    navigator.clipboard.writeText(`${base()}#/admin/${code}?k=${key}`)
    setCopied(true); setTimeout(() => setCopied(false), 1500)
  }

  if (error) return <Shell><div className="card center"><h2>😕 {error}</h2></div></Shell>
  if (!queue) return <Shell><p className="muted center">Cargando…</p></Shell>
  if (!key && session === undefined) return <Shell><p className="muted center">Cargando…</p></Shell>
  if (!key) return (
    <Shell>
      <div className="card center">
        <h2>🔒 Solo el dueño de la fila puede administrarla</h2>
        <p className="muted">{session ? 'Esta fila no pertenece a tu cuenta.' : '¿Es tuya? Inicia sesión desde el inicio.'}</p>
        <a className="btn" href={`#/q/${code}`}>Tomar un turno</a>
        {!session && <a className="btn alt" href="#/">Iniciar sesión</a>}
      </div>
    </Shell>
  )

  return (
    <Shell wide>
      <div className="queue-name">{queue.name}<code>{queue.code}</code></div>
      <div className="admin">
        <div className="card center">
          <p className="muted">Atendiendo ahora</p>
          <div className="now pop" key={serving?.number ?? 0}>{serving ? pad(serving.number) : '—'}</div>
          {serving?.name && <p className="who">{serving.name}</p>}
          <button className="big" onClick={next} disabled={busy || waiting.length === 0}>
            {waiting.length === 0 ? 'Nadie en espera' : busy ? 'Llamando…' : `Llamar siguiente → ${pad(waiting[0].number)}`}
          </button>
          <p className="muted small">{waiting.length} en espera · atención promedio {fmtMin(queue.avg_seconds)}</p>
          <div className="row">
            <a className="btn alt" href={`#/tv/${code}`} target="_blank" rel="noreferrer">📺 Pantalla para TV</a>
            <button className="ghost" onClick={copyAdmin}>{copied ? '¡Copiado!' : '🔑 Copiar link de admin'}</button>
          </div>
        </div>
        <div className="card center">
          <h3>Comparte este QR</h3>
          <QR value={joinUrl(code)} />
          <p className="mono">{code}</p>
          <p className="muted small">{joinUrl(code)}</p>
        </div>
        <div className="card list">
          <h3>En espera ({waiting.length})</h3>
          {waiting.length === 0 && <p className="muted">Todavía nadie. ¡Comparte el QR!</p>}
          {waiting.map((t, i) => (
            <div key={t.id} className="item">
              <b>{pad(t.number)}</b><span>{t.name || 'Sin nombre'}</span>
              <small>{i === 0 ? 'siguiente' : fmtMin(i * queue.avg_seconds)}</small>
              <button className="x" title="Quitar de la fila" onClick={() => skip(t.id)}>✕</button>
            </div>
          ))}
        </div>
      </div>
      <Stats queue={queue} waiting={waiting} serving={serving} />
    </Shell>
  )
}

/* ---------- Estadísticas del negocio ---------- */
function Stats({ queue, waiting, serving }) {
  const [rows, setRows] = useState([])
  const trigger = `${waiting.length}-${serving?.id || ''}`
  useEffect(() => {
    const start = new Date(); start.setHours(0, 0, 0, 0)
    supabase.from('tickets').select('status,created_at,called_at')
      .eq('queue_id', queue.id).gte('created_at', start.toISOString()).limit(2000)
      .then(({ data }) => setRows(data || []))
  }, [queue.id, trigger])

  const served = rows.filter((r) => r.called_at)
  const waits = served.map((r) => (new Date(r.called_at) - new Date(r.created_at)) / 1000)
  const avgWait = waits.length ? waits.reduce((a, b) => a + b, 0) / waits.length : 0
  const left = rows.filter((r) => r.status === 'skipped').length
  const byHour = Array.from({ length: 24 }, () => 0)
  rows.forEach((r) => { byHour[new Date(r.created_at).getHours()]++ })
  const first = byHour.findIndex((n) => n > 0)
  const last = 23 - [...byHour].reverse().findIndex((n) => n > 0)
  const hours = first === -1 ? [] : byHour.slice(Math.max(0, first - 1), Math.min(24, last + 2)).map((n, i) => ({ h: Math.max(0, first - 1) + i, n }))
  const max = Math.max(1, ...byHour)
  const peak = first === -1 ? null : byHour.indexOf(max)

  return (
    <div className="card stats-card">
      <h3>📊 Hoy</h3>
      <div className="kpis">
        <div><b>{rows.length}</b><small>turnos tomados</small></div>
        <div><b>{served.length}</b><small>atendidos</small></div>
        <div><b>{waits.length ? fmtMin(avgWait) : '—'}</b><small>espera promedio</small></div>
        <div><b>{peak === null ? '—' : `${peak}:00`}</b><small>hora pico</small></div>
      </div>
      {hours.length > 0 && (
        <div className="bars" role="img" aria-label="Turnos tomados por hora">
          {hours.map(({ h, n }) => (
            <div key={h} className={h === peak ? 'peak' : ''} title={`${h}:00 · ${n} turnos`}>
              <span style={{ height: `${(n / max) * 100}%` }} />
              <small>{h}h</small>
            </div>
          ))}
        </div>
      )}
      {left > 0 && <p className="muted small">{left} {left === 1 ? 'persona salió' : 'personas salieron'} de la fila</p>}
    </div>
  )
}

/* ---------- Pantalla TV ---------- */
function TV({ code }) {
  const { queue, waiting, serving, error } = useQueue(code)
  const [flash, setFlash] = useState(false)
  const last = useRef(null)
  useEffect(() => {
    if (serving && last.current !== null && serving.number !== last.current) {
      setFlash(true); setTimeout(() => setFlash(false), 2500)
    }
    last.current = serving?.number ?? null
  }, [serving])

  if (error) return <div className="tv"><h1>{error}</h1></div>
  if (!queue) return <div className="tv" />
  return (
    <div className={`tv ${flash ? 'flash' : ''}`}>
      <div className="tv-main">
        <p className="tv-name">{queue.name}</p>
        <p className="muted">Turno</p>
        <div className="tv-num pop" key={serving?.number ?? 0}>{serving ? pad(serving.number) : '—'}</div>
        {serving?.name && <p className="tv-who">{serving.name}</p>}
        <div className="tv-next">
          <span>Siguientes:</span>
          {waiting.slice(0, 4).map((t) => <b key={t.id}>{pad(t.number)}</b>)}
          {waiting.length === 0 && <i>nadie en espera</i>}
        </div>
      </div>
      <div className="tv-side">
        <p>¡Toma tu turno!</p>
        <QR value={joinUrl(code)} size={260} />
        <p className="mono">{code}</p>
        <p className="muted">{waiting.length} en espera</p>
        <Logo small />
      </div>
    </div>
  )
}

/* Barra superior: Mis filas + cerrar sesión */
function TopBar() {
  const session = useSession()
  const [open, setOpen] = useState(false)
  async function logout() {
    await supabase.auth.signOut()
    Object.keys(localStorage).filter((k) => k.startsWith('turnoya:admin:')).forEach((k) => localStorage.removeItem(k))
    setOpen(false); go('/')
  }
  return (
    <header className="top">
      <Logo />
      {session ? (
        <nav className="nav">
          <a className="nav-link" href="#/filas">📋 Mis filas</a>
          <div className="user">
            <button type="button" className="avatar" onClick={() => setOpen(!open)} aria-expanded={open} title={session.user.email}>
              {session.user.email[0].toUpperCase()}
            </button>
            {open && (
              <div className="menu" role="menu">
                <p className="muted small">{session.user.email}</p>
                <a href="#/filas" onClick={() => setOpen(false)}>📋 Mis filas</a>
                <a href="#empezar" onClick={() => { setOpen(false); go('/'); setTimeout(() => document.getElementById('empezar')?.scrollIntoView({ behavior: 'smooth' }), 100) }}>➕ Crear fila</a>
                <button type="button" className="logout" onClick={logout}>🚪 Cerrar sesión</button>
              </div>
            )}
          </div>
        </nav>
      ) : session === null ? (
        <nav className="nav"><a className="nav-link" href="#empezar" onClick={(e) => { e.preventDefault(); go('/'); setTimeout(() => document.getElementById('empezar')?.scrollIntoView({ behavior: 'smooth' }), 100) }}>Soy negocio · Entrar</a></nav>
      ) : null}
    </header>
  )
}

/* ---------- Mis filas ---------- */
function MyQueues() {
  const session = useSession()
  const [list, setList] = useState(null)
  const [copied, setCopied] = useState('')
  useEffect(() => {
    if (!session) return
    const load = () => supabase.rpc('my_queues').then(({ data }) => setList(data || []))
    load()
    const ch = supabase.channel('mis-filas')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'tickets' }, load)
      .subscribe()
    return () => { supabase.removeChannel(ch) }
  }, [session])

  if (session === undefined) return <Shell wide><p className="muted center">Cargando…</p></Shell>
  if (!session) return (
    <Shell><div className="card center"><h2>🔒 Inicia sesión para ver tus filas</h2><a className="btn" href="#/">Ir al inicio</a></div></Shell>
  )
  const total = (list || []).reduce((a, q) => ({ w: a.w + Number(q.waiting), s: a.s + Number(q.served) }), { w: 0, s: 0 })
  return (
    <Shell wide>
      <div className="page-head">
        <div>
          <h1 className="page-title">Mis filas</h1>
          <p className="muted">{session.user.email} · {list?.length ?? 0} {list?.length === 1 ? 'fila' : 'filas'} · {total.w} en espera · {total.s} atendidos</p>
        </div>
        <a className="btn cta-sm" href="#empezar" onClick={(e) => { e.preventDefault(); go('/'); setTimeout(() => document.getElementById('empezar')?.scrollIntoView({ behavior: 'smooth' }), 100) }}>➕ Nueva fila</a>
      </div>
      {list === null ? <p className="muted">Cargando…</p> : list.length === 0 ? (
        <div className="card center"><h2>Todavía no tienes filas</h2><p>Crea la primera en segundos.</p><a className="btn" href="#/">Crear mi fila</a></div>
      ) : (
        <div className="queue-grid">
          {list.map((q) => (
            <div key={q.code} className="card qcard">
              <div className="qcard-head"><h3>{q.name}</h3><code>{q.code}</code></div>
              <div className="qcard-stats">
                <div><b>{q.current_number ? pad(q.current_number) : '—'}</b><small>atendiendo</small></div>
                <div><b>{q.waiting}</b><small>en espera</small></div>
                <div><b>{q.served}</b><small>atendidos</small></div>
              </div>
              <div className="row">
                <a className="btn" href={`#/admin/${q.code}`}>Administrar</a>
                <a className="btn alt" href={`#/tv/${q.code}`} target="_blank" rel="noreferrer">📺 TV</a>
              </div>
              <button type="button" className="ghost" onClick={() => { navigator.clipboard.writeText(joinUrl(q.code)); setCopied(q.code); setTimeout(() => setCopied(''), 1500) }}>
                {copied === q.code ? '¡Link copiado!' : '🔗 Copiar link para clientes'}
              </button>
              <small className="muted">Creada el {new Date(q.created_at).toLocaleDateString('es-EC', { day: 'numeric', month: 'short' })}</small>
            </div>
          ))}
        </div>
      )}
    </Shell>
  )
}

function Shell({ children, wide }) {
  return (
    <main className={`shell ${wide ? 'wide' : ''}`}>
      <TopBar />
      {children}
    </main>
  )
}

/* Aparición al hacer scroll + onda al tocar botones */
function useMotion(view) {
  useEffect(() => {
    const io = new IntersectionObserver((entries) => entries.forEach((e) => {
      if (e.isIntersecting) { e.target.classList.add('in'); io.unobserve(e.target) }
    }), { threshold: 0.12 })
    const t = setTimeout(() => document.querySelectorAll('[data-reveal]:not(.in)').forEach((el) => io.observe(el)), 50)
    return () => { clearTimeout(t); io.disconnect() }
  }, [view])
  useEffect(() => {
    const onDown = (e) => {
      const b = e.target.closest('button, .btn')
      if (!b || b.disabled) return
      const r = b.getBoundingClientRect()
      const s = document.createElement('span')
      s.className = 'ripple'
      const d = Math.max(r.width, r.height)
      s.style.cssText = `width:${d}px;height:${d}px;left:${e.clientX - r.left - d / 2}px;top:${e.clientY - r.top - d / 2}px`
      b.appendChild(s)
      setTimeout(() => s.remove(), 600)
    }
    document.addEventListener('pointerdown', onDown)
    return () => document.removeEventListener('pointerdown', onDown)
  }, [])
}

export default function App() {
  const { view, code } = useRoute()
  useMotion(view + code)
  if (view === 'q' && code) return <Customer key={code} code={code} />
  if (view === 'admin' && code) return <Admin key={code} code={code} />
  if (view === 'tv' && code) return <TV key={code} code={code} />
  if (view === 'filas') return <MyQueues />
  return <Home />
}
