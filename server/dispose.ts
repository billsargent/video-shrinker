import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { run } from './ff.js';
import type { Settings } from './settings.js';

/** Get rid of an original: Recycle Bin, move to an archive folder (keeping structure), or delete. */
export async function dispose(file: string, mode: 'recycle' | 'move' | 'delete', s: Settings): Promise<string | null> {
  if (mode === 'recycle') {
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
