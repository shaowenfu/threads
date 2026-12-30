import {execFileSync} from 'node:child_process'
import {realpathSync} from 'node:fs'
import {isAbsolute,relative} from 'node:path'

// Resolve only explicit, local Git roots. Never use model output as a directory.
export function repositoryRoot(path){
  if(typeof path!=='string'||!isAbsolute(path)||/[\r\n\0]/.test(path))throw Error('请输入本机 Git 仓库的绝对路径')
  try{
    const repo=realpathSync(path)
    const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^GIT_/i.test(k)))
    const root=execFileSync('git',['-C',repo,'rev-parse','--show-toplevel'],{
      env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:5000,windowsHide:true
    }).trimEnd()
    if(!relative(repo,realpathSync(root)))return repo
  }catch{}
  throw Error('目录不可用，请选择 Git 仓库根目录，确认 Git 已安装')
}
