import { bundle } from '../scripts/client.ts';

// The page embeds the bundled browser client, so Vitest builds it before any test imports the page.
export default async function setup() {
  await bundle();
}
