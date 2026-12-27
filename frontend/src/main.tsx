import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import { applyThemeToDocument, useThemeStore } from './stores/themeStore';
import './index.css';

applyThemeToDocument(useThemeStore.getState().theme);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
