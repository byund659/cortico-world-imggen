import { pathToFileURL } from 'node:url';

const ROOT = 'H:/大肥鱼桌宠/Coopanion/resources/app/build/cortico/src/';

export async function resolve(specifier, context, next) {
  if (specifier.startsWith('cortico/')) {
    const rel = specifier.slice('cortico/'.length);
    return { url: pathToFileURL(ROOT + rel).href, shortCircuit: true };
  }
  return next(specifier, context);
}
