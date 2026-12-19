import { ThemeToggle } from '../ThemeToggle';
import { Icon, PairMark } from './Icon';
import type { OidcProvider } from '../lib/oidc';

const PROVIDER_NAME: Record<OidcProvider, string> = {
  google: 'Google',
  microsoft: 'Microsoft',
};

/**
 * Shown before the token gate when the host requires domain verification.
 * The marker lives only in this tab; the raw provider ID token never reaches
 * the browser's application storage.
 */
export function OidcGate({
  provider,
  domain,
  error,
  onSignIn,
}: {
  provider: OidcProvider;
  domain?: string;
  error?: string;
  onSignIn: () => void;
}) {
  return (
    <div className="gate">
      <section className="gate__intro">
        <div className="gate__brand">
          <span className="gate__mark">
            <PairMark size={30} />
          </span>
          <span>CodePair</span>
        </div>
        <p className="gate__eyebrow">Local-first collaborative IDE</p>
        <h1 className="gate__headline">
          This room
          <br />
          is domain-locked.
        </h1>
        <p className="gate__lede">
          The host requires a verified {PROVIDER_NAME[provider]} account before the normal room
          access checks.
        </p>
        <ul className="gate__points">
          <li>
            <Icon name="lock" size={15} />
            {domain ? `Only accounts from ${domain} can enter.` : 'Only the configured domain can enter.'}
          </li>
          <li>
            <Icon name="users" size={15} />
            Your access token still decides what you can do after sign-in.
          </li>
        </ul>
        <p className="gate__foot">The provider sign-in happens directly with {PROVIDER_NAME[provider]}.</p>
      </section>

      <section className="gate__panel" aria-labelledby="oidc-gate-title">
        <ThemeToggle />
        <p className="gate__panel-eyebrow">Domain verification</p>
        <h2 id="oidc-gate-title">Sign in to continue</h2>
        <p className="gate__panel-lede">
          Complete the {PROVIDER_NAME[provider]} sign-in, then return here to use your room link.
        </p>
        {error ? (
          <p className="field-error" role="alert">
            <Icon name="alert" size={14} />
            {error}
          </p>
        ) : null}
        <button className="button button--primary gate__submit" type="button" onClick={onSignIn}>
          Sign in with {PROVIDER_NAME[provider]}
        </button>
        <p className="gate__note">
          This verifies your domain for this tab. Closing the tab or restarting the host requires a
          fresh sign-in.
        </p>
        <p className="gate__version">Local-first · v0.9.0</p>
      </section>
    </div>
  );
}
