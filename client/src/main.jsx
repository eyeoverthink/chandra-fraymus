import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';

// r6 H-2 / review I-3: the page cookie and the X-Chandra-UI token come from /partner/__chandra-ui.js, loaded by
// index.html before this bundle (served by Chandra; the Vite dev server proxies /partner to it).

createRoot(document.getElementById('root')).render(<App />);
