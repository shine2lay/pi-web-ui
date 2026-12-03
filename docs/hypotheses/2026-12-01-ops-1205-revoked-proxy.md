# Ops1205 review: revoked diagnostic proxy stays non-fatal

Problem: the new object-shape check calls `Array.isArray` outside a catch.
On fc60f2b7 a revoked Proxy throws TypeError rather than returning no metadata.
A revoked nested diagnostic could therefore replace the original recovery failure.

Change: keep array rejection, but catch reflection failure at this one boundary.
No new cause, port, capture, retry, application or recovery behavior is authorized.

Measurement: a focused failing-first case must reject a revoked record and a revoked
nested failure diagnostic without throwing; formatting must fall back to UNKNOWN.
Existing plain/array, accessor and Proxy checks remain unchanged.
Wrong if reflection escapes, original failure is replaced, or arrays become valid.

Result: HIT. Sealed focused RED failed on the expected IsArray TypeError;
after the boundary catch, the full changed diagnostic file passed 9/9.
An earlier invocation from the wrong cwd ran zero assertions (missing i18n file),
not counted as RED. Normal landing checks remain mandatory before release.
