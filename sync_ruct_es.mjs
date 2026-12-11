import { pathToFileURL } from 'node:url';

const RUCT_CODELIST_URL =
  'https://datos.canarias.es/api/estadisticas/structural-resources/v1.0/codelists/ISTAC/CL_RUCT_TITULACIONES_UNIVERSITARIAS/~latest/codes.json?limit=500';

/**
 * Fetches official Spanish university degree titles from the RUCT open data mirror (ISTAC).
 * @param {{ query?: string }} options
 * @returns {Promise<Array<{ ruct_code: string, name: string }>>}
 */
export async function fetchRuctDegrees({ query = '' } = {}) {
  const res = await fetch(RUCT_CODELIST_URL, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`RUCT API respondió ${res.status}: ${res.statusText}`);
  }
  const data = await res.json();
  const q = query.trim().toLowerCase();

  return (data.code ?? [])
    .map((item) => ({
      ruct_code: item.id,
      name: item.name?.text?.[0]?.value ?? item.id,
    }))
    .filter((item) => !q || item.name.toLowerCase().includes(q));
}

// CLI: node sync_ruct_es.mjs [filtro]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const query = process.argv.slice(2).join(' ');
  const degrees = await fetchRuctDegrees({ query });
  console.log(`Titulaciones oficiales RUCT encontradas: ${degrees.length}`);
  console.table(degrees.slice(0, 25));
}
