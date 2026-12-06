/**
 * Entry of the core-v2 click-mockup (`client/proto.html`). Shares the app's Vite + Tailwind setup
 * and its stylesheet, nothing else: no API client, no React Query, no router — state lives in
 * memory and localStorage (`store.ts`).
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '../index.css';
import './proto.css';
import { App } from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
