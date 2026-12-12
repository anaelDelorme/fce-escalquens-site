import {pathToFileURL} from 'node:url';

// Requêtes standard vers les API et les pages FFF pré-rendues.
export const ZENROWS_CREDITS_PER_REQUEST = 1;
export const ZENROWS_MAX_CREDITS_PER_RUN = 25;
const usageUrl = 'https://api.zenrows.com/v1/subscriptions/self/details';
const isCreditCount = value => Number.isSafeInteger(value) && value >= 0;
const scheduleRequests = {day: 2, week: 9, month: 41, billing_period: 41};

export async function readZenRowsQuota(apiKey, request = fetch) {
  if (!apiKey) throw new Error('Clé ZenRows absente');
  const response = await request(usageUrl, {
    headers: {'X-API-Key': apiKey, Accept: 'application/json'},
    signal: AbortSignal.timeout(8000),
    redirect: 'error'
  });
  if (!response.ok) throw new Error(`Quota ZenRows : HTTP ${response.status}`);
  const data = await response.json();
  if (!isCreditCount(data.credit_limit) || !isCreditCount(data.usage_credits)) {
    throw new Error('Quota ZenRows indisponible');
  }
  const free = ['free', 'trial'].includes(String(data.plan?.name || '').trim().toLowerCase());
  let spendable = Math.max(0, data.credit_limit - data.usage_credits);
  let coversSchedule = free && data.credit_limit >= scheduleRequests.month * ZENROWS_MAX_CREDITS_PER_RUN;
  for (const cap of data.api_key?.caps || []) {
    if (cap.unavailable) throw new Error('Limite de la clé ZenRows indisponible');
    const requests = scheduleRequests[cap.window];
    if (requests && (!isCreditCount(cap.credits) || cap.credits < requests * ZENROWS_MAX_CREDITS_PER_RUN)) {
      coversSchedule = false;
    }
    if (isCreditCount(cap.remaining_credits)) {
      spendable = Math.min(spendable, cap.remaining_credits);
    } else if (isCreditCount(cap.credits) && isCreditCount(cap.used_credits)) {
      spendable = Math.min(spendable, Math.max(0, cap.credits - cap.used_credits));
    } else {
      throw new Error('Limite de la clé ZenRows indisponible');
    }
  }
  return {free, spendable, coversSchedule};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const quota = await readZenRowsQuota(process.env.ZENROWS_API_KEY);
    // Le dépôt est public. Le journal ne contient ni clé, ni solde du compte.
    if (!quota.coversSchedule) {
      throw new Error('L’enveloppe gratuite du compte ne couvre pas la cadence proposée');
    }
    console.log('Compte ZenRows Free vérifié. Son enveloppe couvre la cadence automatique seule.');
  } catch (error) {
    // Les exceptions réseau peuvent inclure des détails internes. N’afficher que les erreurs connues.
    const detail = /^(?:Clé ZenRows|Quota ZenRows|Limite de la clé ZenRows|L’enveloppe gratuite)/.test(error?.message)
      ? error.message : 'Vérification du quota ZenRows indisponible';
    console.error(detail);
    process.exitCode = 1;
  }
}
