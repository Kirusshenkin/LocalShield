const {contextBridge,ipcRenderer}=require('electron')
contextBridge.exposeInMainWorld('shield',{call:(op,model,port)=>ipcRenderer.invoke('local',op,model,port)})
