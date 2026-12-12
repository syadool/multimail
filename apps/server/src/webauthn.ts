import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type {
  VerifyAuthenticationResponseOpts,
  VerifyRegistrationResponseOpts,
} from "@simplewebauthn/server";

type RegistrationResponseJSON = VerifyRegistrationResponseOpts["response"];
type AuthenticationResponseJSON = VerifyAuthenticationResponseOpts["response"];
type AuthenticatorTransportFuture = NonNullable<
  VerifyAuthenticationResponseOpts["credential"]["transports"]
>[number];

export interface StoredCredential {
  id: string;
  publicKey: Uint8Array;
  counter: number;
  transports?: string[];
}

export interface Rp {
  rpID: string;
  origin: string;
}

/**
 * The WebAuthn ceremony, behind an interface so route tests can run without an authenticator.
 * `challenge` values are base64url strings.
 */
export interface Passkeys {
  registrationOptions(
    rp: Rp,
    user: { id: string; displayName: string },
    exclude: StoredCredential[],
  ): Promise<{ options: unknown; challenge: string }>;
  verifyRegistration(
    rp: Rp,
    response: unknown,
    challenge: string,
  ): Promise<StoredCredential | null>;
  authenticationOptions(rp: Rp): Promise<{ options: unknown; challenge: string }>;
  verifyAuthentication(
    rp: Rp,
    response: unknown,
    challenge: string,
    credential: StoredCredential,
  ): Promise<{ newCounter: number } | null>;
}

const enc = new TextEncoder();

export const simplePasskeys: Passkeys = {
  async registrationOptions(rp, user, exclude) {
    const options = await generateRegistrationOptions({
      rpName: "multimail",
      rpID: rp.rpID,
      userID: enc.encode(user.id),
      userName: user.displayName,
      userDisplayName: user.displayName,
      attestationType: "none",
      excludeCredentials: exclude.map((c) => ({
        id: c.id,
        transports: c.transports as AuthenticatorTransportFuture[] | undefined,
      })),
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    return { options, challenge: options.challenge };
  },

  async verifyRegistration(rp, response, challenge) {
    try {
      const r = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpID,
        requireUserVerification: false,
      });
      if (!r.verified || !r.registrationInfo) return null;
      const c = r.registrationInfo.credential;
      return { id: c.id, publicKey: c.publicKey, counter: c.counter, transports: c.transports };
    } catch {
      return null;
    }
  },

  async authenticationOptions(rp) {
    const options = await generateAuthenticationOptions({
      rpID: rp.rpID,
      userVerification: "preferred",
    });
    return { options, challenge: options.challenge };
  },

  async verifyAuthentication(rp, response, challenge, credential) {
    try {
      const r = await verifyAuthenticationResponse({
        response: response as AuthenticationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: rp.origin,
        expectedRPID: rp.rpID,
        requireUserVerification: false,
        credential: {
          id: credential.id,
          publicKey: credential.publicKey,
          counter: credential.counter,
          transports: credential.transports as AuthenticatorTransportFuture[] | undefined,
        },
      });
      return r.verified ? { newCounter: r.authenticationInfo.newCounter } : null;
    } catch {
      return null;
    }
  },
};
