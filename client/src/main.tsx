import React from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/400.css';
import '@fontsource/ibm-plex-sans/500.css';
import '@fontsource/ibm-plex-sans/600.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import './styles.css';
import { App } from './App';
import { AccountApp, isAccountPath } from './components/accounts/AccountApp';
import { CommunityApp, isCommunityPath } from './components/accounts/CommunityApp';
import { ClaimInvitationApp } from './components/accounts/ClaimInvitationApp';

const container = document.getElementById('root');
if (!container) throw new Error('Root element is missing.');

createRoot(container).render(
  <React.StrictMode>
    {window.location.pathname === '/claim' ? <ClaimInvitationApp /> : isAccountPath(window.location.pathname) ? <AccountApp /> : isCommunityPath(window.location.pathname) ? <CommunityApp /> : <App />}
  </React.StrictMode>,
);
