// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import type { JWTPayload } from "jose";

/** Apply only after verifying the Microsoft token's signature, audience and lifetime. */
export function isInternalEntraIdentity(identity: JWTPayload, tenantId: string): boolean {
  const tenant = tenantId.toLowerCase();
  const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
  const provider = identity.idp === undefined ? identity.iss : identity.idp;
  return (
    identity.tid === tenant &&
    identity.iss === issuer &&
    typeof identity.oid === "string" &&
    identity.oid.length > 0 &&
    (identity.acct === undefined || identity.acct === 0 || identity.acct === "0") &&
    (provider === issuer || provider === `https://sts.windows.net/${tenant}/`)
  );
}
