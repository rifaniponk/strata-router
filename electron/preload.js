const { contextBridge } = require('electron');

const portArg = process.argv.find((a) => a.startsWith('--admin-port='));
const adminPort = portArg ? Number(portArg.split('=')[1]) : 19180;

contextBridge.exposeInMainWorld('strataDesktop', {
  adminBaseUrl: `http://127.0.0.1:${adminPort}`,
  platform: process.platform,
});
