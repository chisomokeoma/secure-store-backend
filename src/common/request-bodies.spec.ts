import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Architecture guard. The global ValidationPipe only validates and strips
 * class-typed bodies; an `any`, inline object or generic body reaches the
 * service untouched, and one of those spread into Prisma `data` is how a
 * tenant admin could write fields they should never control. Every
 * whole-body `@Body()` must therefore be a DTO class.
 */
function controllerFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return controllerFiles(full);
    return name.endsWith('.controller.ts') ? [full] : [];
  });
}

describe('request bodies', () => {
  it('are always validated DTO classes', () => {
    const root = join(__dirname, '..');
    const offenders: string[] = [];
    for (const file of controllerFiles(root)) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(
        /@Body\(\)\s*\w+\??\s*:\s*([^,)]+)/g,
      )) {
        const type = match[1].trim();
        if (!/^[A-Z]\w*Dto$/.test(type)) {
          offenders.push(`${relative(root, file)}: @Body() ${type}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("never reads single fields with @Body('field'), which skips validation", () => {
    // A field read on its own isn't validated: a password sent as a number
    // or an object reached bcrypt and answered 500 (B-9).
    const root = join(__dirname, '..');
    const offenders: string[] = [];
    for (const file of controllerFiles(root)) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(/@Body\(\s*['"`]([^'"`]+)['"`]/g)) {
        offenders.push(`${relative(root, file)}: @Body('${match[1]}')`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
