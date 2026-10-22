#!/usr/bin/env node
// Interactive local setup: the authorization code is never an argument or log.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {Writable} from 'node:stream';
import {createInterface} from 'node:readline/promises';
if(!process.stdin.isTTY)throw new Error('请在本机终端交互运行，授权码不要放入命令行参数');
const destination=path.resolve(process.argv[2]||'./private/openbot-identity.env');
if(fs.existsSync(destination))throw new Error('配置文件已存在，请保留原件；如需新配置，请指定新文件路径');
let muted=false;
const output=new Writable({write(chunk,encoding,done){if(!muted)process.stdout.write(chunk,encoding);done();}});
output.isTTY=true;output.columns=process.stdout.columns;
const rl=createInterface({input:process.stdin,output,terminal:true});
try{
  const email=(await rl.question('用于发验证码的 QQ 邮箱地址：')).trim();
  if(!/^[A-Za-z0-9._+-]+@qq\.com$/i.test(email))throw new Error('请输入普通 @qq.com 邮箱地址');
  process.stdout.write('QQ 邮箱生成的 SMTP 授权码（输入不显示）：');muted=true;
  const password=(await rl.question('')).trim();muted=false;process.stdout.write('\n');
  if(!/^[A-Za-z0-9]{8,128}$/.test(password))throw new Error('授权码格式不正确，请使用邮箱生成的授权码');
  fs.mkdirSync(path.dirname(destination),{recursive:true,mode:0o700});
  const folder=fs.lstatSync(path.dirname(destination));
  if(!folder.isDirectory()||folder.isSymbolicLink()||folder.uid!==process.getuid()||(folder.mode&0o077))throw new Error('配置文件夹必须为当前用户私有（0700）');
  const text=['BETTER_AUTH_URL=http://127.0.0.1:4319','BETTER_AUTH_SECRET='+crypto.randomBytes(32).toString('hex'),'SMTP_HOST=smtp.qq.com','SMTP_PORT=465','SMTP_USER='+email,'SMTP_FROM='+email,'SMTP_PASS='+password,''].join('\n');
  fs.writeFileSync(destination,text,{flag:'wx',mode:0o600});
  process.stdout.write('已保存本机私有配置：'+destination+'\n未发送邮件。\n');
}finally{muted=false;rl.close();}
