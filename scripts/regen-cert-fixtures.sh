#!/usr/bin/env bash
# Regenerate tests/fixtures/cert-login/*.p12 (test root, sub-CA, user, expired,
# untrusted). Run when the fixtures become stale (the "expired" one needs
# regenerating periodically; the rest are valid for 10 years).
#
# Outputs are committed to the repo so CI doesn't need openssl available.
set -euo pipefail

cd "$(dirname "$0")/../tests/fixtures/cert-login"

PASSPHRASE="secret"

# Trust root
openssl req -x509 -newkey rsa:2048 -keyout test-root.key -out test-root.pem -days 3650 -nodes \
  -subj "/C=ES/O=Sede Test CA/OU=Test Roots/CN=Sede Test Root"

# Sub-CA (mimics "AC FNMT Usuarios")
openssl req -newkey rsa:2048 -keyout test-subca.key -out test-subca.csr -nodes \
  -subj "/C=ES/O=Sede Test CA/CN=Sede Test Usuarios"
openssl x509 -req -in test-subca.csr -CA test-root.pem -CAkey test-root.key -CAcreateserial \
  -extfile <(printf "basicConstraints=CA:TRUE\nkeyUsage=keyCertSign,cRLSign") \
  -days 3650 -out test-subca.pem

# Valid user cert (NIF embedded in subject.serialNumber per FNMT-Persona Física)
openssl req -newkey rsa:2048 -keyout test-user.key -out test-user.csr -nodes \
  -subj "/C=ES/CN=DAYTON TRAVIS - 12345678X/SN=DAYTON/GN=TRAVIS/serialNumber=IDCES-12345678X"
openssl x509 -req -in test-user.csr -CA test-subca.pem -CAkey test-subca.key -CAcreateserial \
  -days 365 -out test-user.pem
openssl pkcs12 -export -out test-user.p12 -inkey test-user.key -in test-user.pem \
  -certfile test-subca.pem -name "Sede Test User" -password pass:"$PASSPHRASE"

# Expired user cert
openssl req -newkey rsa:2048 -keyout test-expired.key -out test-expired.csr -nodes \
  -subj "/C=ES/CN=GARCIA MARIA - 87654321Y/serialNumber=IDCES-87654321Y"
openssl x509 -req -in test-expired.csr -CA test-subca.pem -CAkey test-subca.key \
  -days -1 -out test-expired.pem
openssl pkcs12 -export -out test-expired.p12 -inkey test-expired.key -in test-expired.pem \
  -certfile test-subca.pem -name "Sede Expired User" -password pass:"$PASSPHRASE"

# Untrusted (self-signed, not chaining to test root)
openssl req -x509 -newkey rsa:2048 -keyout test-untrusted.key -out test-untrusted.pem -days 365 -nodes \
  -subj "/C=ES/CN=UNKNOWN USER - 11111111X/serialNumber=IDCES-11111111X"
openssl pkcs12 -export -out test-untrusted.p12 -inkey test-untrusted.key -in test-untrusted.pem \
  -name "Untrusted" -password pass:"$PASSPHRASE"

# Cleanup intermediate files (keys, csrs, srl) so only the .p12 + .pem are committed.
rm -f *.csr *.srl
echo "Done. Fixtures in $(pwd):"
ls -la *.p12 *.pem
