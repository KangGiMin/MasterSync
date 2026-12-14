import { contextBridge, ipcRenderer } from 'electron';
import type { WorkspaceApi } from './api.js';

const workspace: WorkspaceApi = {
  getState: () => ipcRenderer.invoke('workspace:get-state'),
  subscribe(listener) {
    const receive: Parameters<typeof ipcRenderer.on>[1] = (_event, state) => listener(state);
    ipcRenderer.on('workspace:state', receive);
    return () => { ipcRenderer.removeListener('workspace:state', receive); };
  },
  hide: () => ipcRenderer.invoke('workspace:hide'),
  push: () => ipcRenderer.invoke('workspace:push'),
  pull: () => ipcRenderer.invoke('workspace:pull'),
  setPreference: (key, enabled) => ipcRenderer.invoke('workspace:preference', { key, enabled }),
  pickFolder: () => ipcRenderer.invoke('workspace:pick-folder'),
  saveSettings: (settings) => ipcRenderer.invoke('workspace:settings', settings),
  signIn: (credentials) => ipcRenderer.invoke('workspace:sign-in', credentials),
  signOut: () => ipcRenderer.invoke('workspace:sign-out'),
  copyBridgeToken: () => ipcRenderer.invoke('workspace:copy-bridge-token'),
};

contextBridge.exposeInMainWorld('workspace', workspace);
