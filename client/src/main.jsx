import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';

// r6 H-2: tokenless admin writes from this page need Chandra's HttpOnly page cookie. The production server sets it on the
// page load; under the Vite dev server the page does not come from Chandra, so ask for it once (same-origin fetches send
// and store cookies by default). A failure (pairing required, or an app test running) only means admin writes ask again.
fetch('/api/ui/session', { credentials: 'same-origin' }).catch(() => {});

createRoot(document.getElementById('root')).render(<App />);
