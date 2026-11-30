import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { run } from './ff.js';
import type { Settings } from './settings.js';

const driveTypes = new Map<string, boolean>();
/** True for UNC paths and mapped network drives (cached per drive letter). */
export async function isNetworkPath(file: string) {
  if (file.startsWith('\\\\')) return true;
  const root = path.parse(path.resolve(file)).root.toUpperCase();
  if (!driveTypes.has(root)) {
    const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', '[IO.DriveInfo]::new($env:VR_ROOT).DriveType'], { env: { ...process.env, VR_ROOT: root } });
    driveTypes.set(root, r.stdout.toString().trim() === 'Network');
  }
  return driveTypes.get(root)!;
}

/** Get rid of an original: Recycle Bin, move to an archive folder (keeping structure), or delete. */
export async function dispose(file: string, mode: 'recycle' | 'move' | 'delete', s: Settings): Promise<string | null> {
  if (mode === 'recycle') {
    // Network drives have no Recycle Bin: Windows would silently delete the file permanently. Refuse instead.
    if (await isNetworkPath(file)) throw new Error('Recycle Bin is not available on network drives (the file would be permanently deleted). Use "Move original to folder" for this library.');
    const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      "Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:VR_FILE,'OnlyErrorDialogs','SendToRecycleBin')"],
      { env: { ...process.env, VR_FILE: file } });
    if (r.code || fs.existsSync(file)) throw new Error('recycle failed: ' + r.stderr.trim().slice(-200));
    return null;
  }
  if (mode === 'move') {
    if (!s.moveDir) throw new Error('No "move originals" folder set');
    const lower = file.toLowerCase();
    const root = s.folders.map((f) => path.resolve(f)).find((f) => lower.startsWith(f.toLowerCase().replace(/[\\/]$/, '') + path.sep));
    const rel = root ? path.join(path.basename(root), path.relative(root, file)) : path.basename(file);
    let dest = path.join(s.moveDir, rel);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const p = path.parse(dest);
    for (let i = 1; fs.existsSync(dest); i++) dest = path.join(p.dir, `${p.name} (${i})${p.ext}`);
    try { await fsp.rename(file, dest); } catch (e: any) {
      if (e.code !== 'EXDEV') throw e;
      await fsp.copyFile(file, dest);
      await fsp.unlink(file);
    }
    return dest;
  }
  await fsp.unlink(file);
  return null;
}
