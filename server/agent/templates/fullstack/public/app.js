// React page written by the app builder (plain React.createElement, no JSX, no build step). Extend it for the spec.
/* global React, ReactDOM */
(function main() {
  const h = React.createElement;
  const { useState, useEffect } = React;

  async function api(method, url, body) {
    const res = await fetch(url, { method, credentials: 'same-origin', headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function Login({ onLogin }) {
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [error, setError] = useState('');
    async function submit(event, register) {
      event.preventDefault();
      setError('');
      try {
        if (register) await api('POST', '/api/register', { username, password });
        onLogin(await api('POST', '/api/login', { username, password }));
      } catch (e) { setError(e.message); }
    }
    return h('form', { onSubmit: e => submit(e, false) },
      h('h2', null, 'Sign in'),
      h('input', { placeholder: 'username', value: username, onChange: e => setUsername(e.target.value), autoComplete: 'username' }),
      h('input', { placeholder: 'password', type: 'password', value: password, onChange: e => setPassword(e.target.value), autoComplete: 'current-password' }),
      h('button', { type: 'submit' }, 'Sign in'),
      h('button', { type: 'button', onClick: e => submit(e, true) }, 'Register'),
      error && h('p', { className: 'error' }, error));
  }

  function App() {
    const [user, setUser] = useState(null);
    const [loaded, setLoaded] = useState(false);
    useEffect(() => { api('GET', '/api/me').then(setUser, () => setUser(null)).finally(() => setLoaded(true)); }, []);
    if (!loaded) return h('p', null, 'Loading…');
    if (!user) return h('main', null, h('h1', null, 'App'), h(Login, { onLogin: setUser }));
    return h('main', null,
      h('h1', null, 'App'),
      h('section', null, `Signed in as ${user.username} (${user.role}) `,
        h('button', { onClick: () => api('POST', '/api/logout').then(() => setUser(null)) }, 'Sign out')));
  }

  ReactDOM.createRoot(document.getElementById('root')).render(h(App));
}());
