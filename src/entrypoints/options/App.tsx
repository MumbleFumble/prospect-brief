import { useEffect, useState } from 'react';
import { PROVIDERS, PROVIDER_IDS, type ProviderId } from '../../lib/providers';
import {
  getActiveProvider,
  getAllProviderKeys,
  getAllProviderModels,
  setActiveProvider,
  setProviderKey,
  setProviderModel,
} from '../../lib/provider-settings';
import { DEFAULT_MODEL, getSettings, saveSettings, type SellerProfile } from '../../lib/settings';

export default function App() {
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState(DEFAULT_MODEL);
  const [activeProvider, setActiveProviderState] = useState<ProviderId>('anthropic');
  const [extraKeys, setExtraKeys] = useState<Record<string, string>>({ openai: '', google: '' });
  const [extraModels, setExtraModels] = useState<Record<string, string>>({ openai: '', google: '' });
  const [whatYouSell, setWhatYouSell] = useState('');
  const [idealCustomer, setIdealCustomer] = useState('');
  const [valueProps, setValueProps] = useState<string[]>(['', '', '']);
  const [competitors, setCompetitors] = useState('');
  const [saved, setSaved] = useState(false);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    getSettings().then((s) => {
      setApiKey(s.apiKey);
      setModel(s.model);
      setWhatYouSell(s.sellerProfile.whatYouSell);
      setIdealCustomer(s.sellerProfile.idealCustomer);
      const vp = [...s.sellerProfile.valueProps];
      while (vp.length < 3) vp.push('');
      setValueProps(vp.slice(0, 3));
      setCompetitors(s.sellerProfile.competitors.join(', '));
      setLoaded(true);
    });
    getActiveProvider().then(setActiveProviderState);
    getAllProviderKeys().then((keys) => {
      setExtraKeys({ openai: keys.openai, google: keys.google });
    });
    getAllProviderModels().then((models) => {
      setExtraModels({ openai: models.openai, google: models.google });
    });
  }, []);

  function setValueProp(i: number, v: string) {
    setValueProps((prev) => prev.map((p, j) => (j === i ? v : p)));
  }

  async function onSave(e: React.FormEvent) {
    e.preventDefault();
    const profile: SellerProfile = {
      whatYouSell: whatYouSell.trim(),
      idealCustomer: idealCustomer.trim(),
      valueProps: valueProps.map((v) => v.trim()).filter(Boolean),
      competitors: competitors
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean),
    };
    await saveSettings({
      apiKey: apiKey.trim(),
      model: model.trim() || DEFAULT_MODEL,
      sellerProfile: profile,
    });
    // Provider settings (ak-001): the active provider plus
    // each non-Anthropic provider's key and model override.
    // Configuring a provider (a non-empty key) is the moment
    // its API host is requested as an optional permission —
    // best-effort: the request never blocks saving, and a
    // refusal is surfaced by generation later, not hidden.
    await setActiveProvider(activeProvider);
    for (const id of PROVIDER_IDS) {
      if (id === 'anthropic') continue;
      const key = (extraKeys[id] ?? '').trim();
      await setProviderKey(id, key);
      await setProviderModel(id, (extraModels[id] ?? '').trim());
      if (key && typeof chrome !== 'undefined' && chrome.permissions?.request) {
        await chrome.permissions
          .request({ origins: [PROVIDERS[id].hostPermission] })
          .catch(() => false);
      }
    }
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  }

  if (!loaded)
    return (
      <main>
        <p>Loading…</p>
      </main>
    );

  return (
    <main>
      <h1>Prospect Brief — Options</h1>
      <form onSubmit={onSave}>
        <label>
          Anthropic API key
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder="sk-ant-…"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <p className="hint">
          Your key is stored only in this browser (chrome.storage.local). It is never sent anywhere
          except api.anthropic.com.
        </p>
        <label>
          Model
          <input
            type="text"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            spellCheck={false}
          />
        </label>
        <p className="hint">Default: {DEFAULT_MODEL}</p>

        <h2>API providers</h2>
        <p className="hint">
          One key per provider, stored only in this browser (chrome.storage.local). Each key is
          only ever sent to its own provider&apos;s API. Clearing a key field and saving removes
          that key.
        </p>
        <label>
          Active provider
          <select
            value={activeProvider}
            onChange={(e) => setActiveProviderState(e.target.value as ProviderId)}
          >
            {PROVIDER_IDS.map((id) => (
              <option key={id} value={id}>
                {PROVIDERS[id].label}
              </option>
            ))}
          </select>
        </label>
        {PROVIDER_IDS.filter((id) => id !== 'anthropic').map((id) => (
          <div key={id}>
            <label>
              {PROVIDERS[id].label} API key
              <input
                type="password"
                value={extraKeys[id] ?? ''}
                onChange={(e) => setExtraKeys((prev) => ({ ...prev, [id]: e.target.value }))}
                placeholder={PROVIDERS[id].keyPlaceholder}
                autoComplete="off"
                spellCheck={false}
              />
            </label>
            <label>
              {PROVIDERS[id].label} model (optional)
              <input
                type="text"
                value={extraModels[id] ?? ''}
                onChange={(e) => setExtraModels((prev) => ({ ...prev, [id]: e.target.value }))}
                placeholder={PROVIDERS[id].defaultModel}
                spellCheck={false}
              />
            </label>
          </div>
        ))}

        <h2>Your seller profile</h2>
        <p className="hint">
          Optional. When set, talking points connect your product to each prospect&apos;s situation
          instead of staying generic.
        </p>
        <label>
          What you sell
          <input
            type="text"
            value={whatYouSell}
            onChange={(e) => setWhatYouSell(e.target.value)}
            placeholder="e.g. Checkout optimization for Shopify Plus stores"
            spellCheck={true}
          />
        </label>
        <label>
          Ideal customer
          <input
            type="text"
            value={idealCustomer}
            onChange={(e) => setIdealCustomer(e.target.value)}
            placeholder="e.g. Mid-market DTC brands doing $10M+ online"
            spellCheck={true}
          />
        </label>
        <label>
          Value prop 1
          <input
            type="text"
            value={valueProps[0] ?? ''}
            onChange={(e) => setValueProp(0, e.target.value)}
            placeholder="e.g. Lift checkout conversion by 12%"
            spellCheck={true}
          />
        </label>
        <label>
          Value prop 2
          <input
            type="text"
            value={valueProps[1] ?? ''}
            onChange={(e) => setValueProp(1, e.target.value)}
            spellCheck={true}
          />
        </label>
        <label>
          Competitors (comma-separated)
          <input
            type="text"
            value={competitors}
            onChange={(e) => setCompetitors(e.target.value)}
            placeholder="e.g. Segment, HubSpot, Salesforce"
            spellCheck={false}
          />
        </label>
        <p className="hint">
          If a prospect already uses one of these, the brief flags it and angles for displacement.
        </p>
        <label>
          Value prop 3
          <input
            type="text"
            value={valueProps[2] ?? ''}
            onChange={(e) => setValueProp(2, e.target.value)}
            spellCheck={true}
          />
        </label>

        <button type="submit">Save</button>
        {saved && <span className="saved">Saved ✓</span>}
      </form>
    </main>
  );
}
