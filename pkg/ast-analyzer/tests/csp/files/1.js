([{"content-security-policy":"","from":"none"}]) // csp-none
([{"content-security-policy":"script-src 'self'","from":"header"}]) // strict
([{"content-security-policy":"script-src 'self' 'unsafe-inline' 'unsafe-eval'","from":"header"}]) // csp-unsafe-inline csp-unsafe-eval
([{"content-security-policy":"script-src 'nonce-abc' 'unsafe-inline'","from":"header"}]) // strict
([{"content-security-policy":"default-src *","from":"report-only header"}]) // csp-report-only csp-wildcard
([{"content-security-policy":"img-src 'self'","from":"meta"}]) // csp-no-script-src
([{"content-security-policy":"script-src 'strict-dynamic' https: 'nonce-x'; require-trusted-types-for 'script'","from":"header"}]) // csp-trusted-types
({"from":"header","to":"footer"}) // none
