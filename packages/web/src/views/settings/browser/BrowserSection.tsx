import type { ProfileAccess } from '@opentruffle/shared';
import { ArrowSquareOut, Globe, Plus, SignIn, Trash, X } from '@phosphor-icons/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type FormEvent, useState } from 'react';
import { Button, buttonClass } from '../../../components/ui/Button';
import { TextField } from '../../../components/ui/Field';
import { api, browserSignInUrl } from '../../../lib/api';
import { errorMessage, toast } from '../../../lib/toast';
import { Badge, ConfirmDialog, EmptyState, inputClass, Loaded, Panel, SectionHeader, useDialogState } from '../ui';
import { normaliseSiteInput, profileForSite, signInStartUrl, validProfileName } from './model';

const KEY = ['browser', 'profiles'] as const;

function useProfiles() {
  return useQuery({
    queryKey: KEY,
    queryFn: async ({ signal }) => {
      const r = await api.call('GET /browser/profiles', { signal });
      // Profiles with browser data but no grants entry yet browse anonymously.
      const byName = new Map(r.access.map((a) => [a.profile, a]));
      for (const p of r.profiles) {
        if (!byName.has(p)) byName.set(p, { profile: p, signed_in: false, signed_in_at: null, sites: [] });
      }
      return [...byName.values()].sort((a, b) => a.profile.localeCompare(b.profile));
    },
  });
}

/** Open the sign-in page of a profile in a new tab (noVNC; the person signs in themselves). */
function openSignIn(profile: string, url?: string): void {
  window.open(browserSignInUrl(profile, url), '_blank', 'noopener,noreferrer');
}

function SiteChip({ profile, site }: { profile: string; site: string }) {
  const qc = useQueryClient();
  const revoke = useMutation({
    mutationFn: () => api.call('DELETE /browser/profiles/:profile/sites/:site', { params: { profile, site } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: KEY }),
    onError: (e) => toast.error('Not changed', { body: errorMessage(e) }),
  });
  return (
    <li
      className="inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-glass-strong pr-1 pl-3 text-[13px] text-ink"
      data-testid="allowed-site"
    >
      <Globe size={13} className="text-ink-3" />
      {site}
      <button
        type="button"
        onClick={() => revoke.mutate()}
        disabled={revoke.isPending}
        aria-label={`Stop allowing ${site} for ${profile}`}
        className="grid size-6 place-items-center rounded-full text-ink-3 hover:bg-accent-soft hover:text-ink"
      >
        <X size={12} />
      </button>
    </li>
  );
}

function AllowSiteForm({ profile }: { profile: string }) {
  const qc = useQueryClient();
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const grant = useMutation({
    mutationFn: (site: string) =>
      api.call('PUT /browser/profiles/:profile/sites', { params: { profile }, body: { site } }),
    onSuccess: (r) => {
      setValue('');
      void qc.invalidateQueries({ queryKey: KEY });
      toast.success(`It may now browse ${r.access.sites.at(-1)?.site ?? 'that site'} as ${profile}`);
    },
    onError: (e) => setError(errorMessage(e)),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const site = normaliseSiteInput(value);
    if (!site) {
      setError('Enter a site such as amctheatres.com');
      return;
    }
    setError(null);
    grant.mutate(site);
  };
  return (
    <form onSubmit={submit} className="mt-2 flex flex-wrap items-start gap-2">
      <label className="min-w-0 flex-1">
        <span className="sr-only">Site to allow for {profile}</span>
        <input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder="Allow another site, e.g. amctheatres.com"
          className={inputClass('w-full')}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={error ? true : undefined}
        />
        {error ? (
          <span className="mt-1 block text-[13px] text-stop" role="alert">
            {error}
          </span>
        ) : null}
      </label>
      <Button type="submit" size="sm" icon={<Plus size={14} />} loading={grant.isPending} className="mt-1.5">
        Allow
      </Button>
    </form>
  );
}

function ProfileCard({ p, onDelete }: { p: ProfileAccess; onDelete: () => void }) {
  return (
    <article className="glass rounded-[22px] px-4 py-4" data-testid="browser-profile" data-profile={p.profile}>
      <header className="mb-2 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-[16px] font-semibold text-ink">{p.profile}</h3>
            {p.signed_in ? <Badge tone="accent">Signed in</Badge> : <Badge>No sign-in</Badge>}
          </div>
          <p className="mt-0.5 text-[13px] text-ink-3">
            {p.signed_in
              ? p.sites.length
                ? 'It may browse only the sites below with this sign-in.'
                : 'It may not browse any site with this sign-in yet.'
              : 'Browses without signing in to anything.'}
          </p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          <Button size="sm" icon={<SignIn size={14} />} onClick={() => openSignIn(p.profile, signInStartUrl(p.sites))}>
            Sign in
          </Button>
          <Button size="sm" variant="ghost" icon={<Trash size={14} />} onClick={onDelete}>
            Delete
          </Button>
        </div>
      </header>
      {p.sites.length ? (
        <ul className="flex flex-wrap gap-1.5" aria-label={`Sites allowed for ${p.profile}`}>
          {p.sites.map((s) => (
            <SiteChip key={s.site} profile={p.profile} site={s.site} />
          ))}
        </ul>
      ) : null}
      {p.signed_in ? <AllowSiteForm profile={p.profile} /> : null}
    </article>
  );
}

function NewSignIn() {
  const qc = useQueryClient();
  const [site, setSite] = useState('');
  const [profile, setProfile] = useState('');
  const [allow, setAllow] = useState(false);
  // Each message goes under the field it is about.
  const [error, setError] = useState<{ site?: string; profile?: string } | null>(null);
  const [fallback, setFallback] = useState<{ profile: string; href: string } | null>(null);
  const normal = normaliseSiteInput(site);
  const suggested = normal ? profileForSite(normal) : '';
  const name = profile.trim() || suggested;
  const start = useMutation({
    mutationFn: async (v: { name: string; site: string; win: Window | null }) => {
      await api.call('PUT /browser/profiles/:profile/sites', { params: { profile: v.name }, body: { site: v.site } });
      return { name: v.name, href: browserSignInUrl(v.name, `https://${v.site}/`), win: v.win };
    },
    onSuccess: (r) => {
      if (r.win && !r.win.closed) {
        r.win.location.assign(r.href);
        setFallback(null);
      } else {
        setFallback({ profile: r.name, href: r.href });
      }
      setSite('');
      setProfile('');
      setAllow(false);
      setError(null);
      void qc.invalidateQueries({ queryKey: KEY });
    },
    onError: (e, v) => {
      if (v.win && !v.win.closed) v.win.close();
      setError({ site: errorMessage(e) });
    },
  });
  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!normal) {
      setError({ site: 'Enter the site to sign in to, e.g. amctheatres.com' });
      return;
    }
    if (!validProfileName(name)) {
      setError({ profile: 'Profile names use a–z, 0–9, - and _' });
      return;
    }
    setError(null);
    setFallback(null);
    if (!allow) {
      // No async grant needed: open directly inside the user gesture so popup blockers allow it.
      openSignIn(name, `https://${normal}/`);
      setSite('');
      setProfile('');
      void qc.invalidateQueries({ queryKey: KEY });
      return;
    }
    // Pre-open a blank window synchronously during the user gesture before awaiting the grant
    // write, severing opener; if a popup blocker still blocks it, offer a clickable link below.
    const win = typeof window !== 'undefined' ? window.open('about:blank', '_blank') : null;
    if (win) win.opener = null;
    start.mutate({ name, site: normal, win });
  };
  return (
    <Panel
      title="Sign in to a site"
      description="Opens the box's browser in a new tab. You sign in yourself; your password never reaches the assistant."
      testId="browser-new-sign-in"
    >
      <form className="flex flex-col gap-3" onSubmit={handleSubmit}>
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            label="Site"
            value={site}
            onChange={(e) => setSite(e.target.value)}
            placeholder="amctheatres.com"
            autoComplete="off"
            spellCheck={false}
            error={error?.site}
          />
          <TextField
            label="Profile"
            value={profile}
            onChange={(e) => setProfile(e.target.value.toLowerCase())}
            placeholder={suggested || 'amc'}
            hint="One profile per site or account keeps sign-ins apart."
            autoComplete="off"
            spellCheck={false}
            error={error?.profile}
          />
        </div>
        <label className="flex items-start gap-3 text-[14.5px] text-ink">
          <input
            type="checkbox"
            checked={allow}
            onChange={(e) => setAllow(e.target.checked)}
            className="mt-1 size-4 accent-[var(--accent)]"
          />
          <span>
            Let the assistant browse {normal ?? 'this site'} with this sign-in
            <span className="block text-[13px] text-ink-3">
              Without this, it cannot open the site in this profile. You can allow it later here or when you finish
              signing in.
            </span>
          </span>
        </label>
        {fallback ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-[16px] bg-accent-soft px-3 py-2 text-[13.5px] text-ink"
            data-testid="browser-signin-fallback"
          >
            <span>The browser blocked the new tab. Open it directly:</span>
            <a
              href={fallback.href}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonClass('primary', 'sm')}
              onClick={() => setFallback(null)}
            >
              <ArrowSquareOut size={14} /> Open sign-in for {fallback.profile}
            </a>
          </div>
        ) : null}
        <div className="flex justify-end">
          <Button type="submit" variant="primary" icon={<ArrowSquareOut size={15} />} loading={start.isPending}>
            Open sign-in
          </Button>
        </div>
      </form>
    </Panel>
  );
}

/**
 * Settings → Browser (A16, A17): the local browser's profiles, whether each holds a
 * sign-in, the sites the assistant may browse with it, and signing in through noVNC.
 */
export function BrowserSection() {
  const qc = useQueryClient();
  const profiles = useProfiles();
  const [deleting, showDelete, hideDelete] = useDialogState<string>();
  const remove = useMutation({
    mutationFn: (profile: string) => api.call('DELETE /browser/profiles/:profile', { params: { profile } }),
    onSuccess: (_r, profile) => {
      toast.success(`${profile} deleted`);
      void qc.invalidateQueries({ queryKey: KEY });
      hideDelete();
    },
    onError: (e) => toast.error('Not deleted', { body: errorMessage(e) }),
  });
  return (
    <div>
      <SectionHeader
        title="Browser"
        description="The assistant's own browser on this box. It uses a site where you are signed in only after you allow that site, and cookies never leave the box."
      />
      <NewSignIn />
      <Panel title="Profiles" testId="browser-profiles">
        <Loaded query={profiles} label="Loading profiles">
          {(list) =>
            list.length === 0 ? (
              <EmptyState
                title="No profiles yet"
                body="A profile appears when the assistant first browses with it or when you sign in to a site above."
              />
            ) : (
              <div className="flex flex-col gap-3">
                {list.map((p) => (
                  <ProfileCard key={p.profile} p={p} onDelete={() => showDelete(p.profile)} />
                ))}
              </div>
            )
          }
        </Loaded>
      </Panel>
      <p className="px-1 text-[13px] text-ink-3">
        Site skills (Settings → Tools) tell the assistant how to use particular sites.{' '}
        <Link
          to="/settings/$section"
          params={{ section: 'tools' }}
          className={buttonClass('ghost', 'sm', 'inline-flex')}
        >
          See skills
        </Link>
      </p>
      <ConfirmDialog
        open={deleting !== null}
        onClose={hideDelete}
        title={`Delete the ${deleting ?? ''} profile?`}
        body="Signs out of every site in it and deletes its cookies, history and stored credentials from the box."
        confirmLabel="Delete"
        busy={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting)}
      />
    </div>
  );
}
