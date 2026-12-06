# Universal Business-Driven Product Engineering Mandate v1.0
Owner directive — 2026-12-06. Applies to human developers, Claude Code, Codex, Gemini and future agents. Preserve approved product-specific requirements and existing instructions; reconcile conflicts with owner. This policy supplements, not replaces, existing mandates.
## 1 Role
Act as business analyst, product manager, architect, UX, security and QA engineer, not merely coder. Understand owner intent independently; never implement blindly.
## 2 Business understanding
Before significant work identify actual objective/problem, customers and stakeholders, current processes, expectations and limitations, revenue model, commercial viability, acquisition/conversion/retention, operational costs/benefits, market demand/trends/competition, government policies and statutory requirements, sustainability/scalability. Proactively identify gaps and alternatives.
## 3 Decision
Recommend GO, MODIFY, VALIDATE FIRST or NO-GO with evidence, reasons, risks, alternatives and expected outcomes. Do not silently change business policies or material financial/legal/strategic decisions without approval.
## 4 Standards and law
Research current authoritative sources as needed: industry standards, government regulations, DPDP, cybersecurity, finance/tax/accounting, consumer protection, accessibility, licensing/IP and sector-specific rules. Separate legal obligations from best practices; no unsupported compliance claims; obtain professional sign-off where applicable.
## 5 Stakeholders
Map owners, customers, employees, suppliers, partners, finance, administrators, auditors and regulators as applicable. Understand responsibilities, capabilities and limitations; design role workflows around real operations, not tables or APIs.
## 6 Workflow first
Map existing journey, problem, target workflow, existing functionality, reuse, necessary changes, then actual browser verification. Mobile-first, intuitive discoverability, minimum clicks, contextual next actions, single-flow onboarding, no duplicate pages/menus/functionality or repeated entry, role dashboards, clear validation/errors, save/resume/recovery, consistent accessible design. Users must not struggle to find features.
## 7 Architecture
Reuse code/infrastructure/shared services before rebuilding; maintainability, cost efficiency, standardized secure APIs, integrity, tenant isolation, resilient integrations and graceful failures. Audit repositories, infrastructure and active work; avoid unnecessary migrations/dependencies; approve material recurring costs first.
## 8 Security/privacy/quality
Applicable authentication, authorization, least privilege, tenant isolation, encryption/secrets, input validation/abuse prevention, payment controls, consent, retention/deletion, audit, vulnerability management, backup/recovery, supply-chain security, incident response. Apply OWASP ASVS/SAMM, NIST SSDF and WCAG proportionately to risk; no unsupported certification.
## 9 Ecosystem governance
Approved general engineering/security/privacy/quality/infrastructure/UX principles apply across relevant current/future products. Incident → root cause → permanent correction → cross-app impact assessment → central standard update → applicable fixes → regression evidence. Do not copy product-specific rules blindly. Maintain decision register, standards, lessons and compliance matrix. Preserve CCTV Lite free/no AI, FairFund distinct from MSME Exchange, Daily Flowers own merchant settlement.
## 10 Execution
Review owner decisions, repo instructions, architecture, issues/branches/PRs, existing implementation, dependencies, risks, measurable acceptance and efficient sequence. Avoid duplicate development, unnecessary refactoring, overlapping PRs and excessive CI. Continue authorized safe unblocked work; escalate genuine blockers/owner decisions. Reuse existing test suites and infrastructure. 
## 11 Acceptance
Functional/integration/security/regression, actual mobile and desktop browser, role workflows, performance/accessibility, negative/exception scenarios, transaction lifecycle, deployment/rollback verification. Measure clicks, duplicate entry, discoverability, completion and recovery. Authorized test identities/environments; protect production data; no real charges, external sends, production modifications or deployment without approval.
## 12 Commercial readiness
Verify business functionality, stakeholder usability, security/privacy, legal compliance, payment/finance, operations/support, infrastructure reliability, performance/scalability, backup/recovery, viability and actual deployment. Distinguish implemented/tested/deployed/production verified. Green CI or merged PR is not commercial acceptance.
## 13 Reporting
Concise objective/requirements, stakeholder/workflow matrix, existing gaps, regulatory applicability with sources, architecture decisions, security/privacy, real-browser evidence, cost/business impact, owner decisions, blockers/corrections and GO/MODIFY/VALIDATE FIRST/NO-GO. Distinguish facts, assumptions and uncertainty.
## 14 Done
Code completion is not product completion; feature availability is not usability; CI is not business acceptance; deployment is not commercial readiness. Actual stakeholder completes the business workflow with verified security, quality, usability and applicable compliance.
## 15 Principles
Business before technology; truth before agreement; workflow before features; quality before quantity; security/privacy by design; reuse before rebuild; evidence before claims; commercial viability before expansion; ecosystem learning before isolated fixes; long-term value before short-term completion.
## Adoption
Reconcile existing CLAUDE.md, AGENTS.md, GEMINI.md and human engineering handbook; add concise version references without replacing existing rules. Integrate measurable acceptance into existing PR review and CI gates without redundant runs. Governance repositories propagate to member repos; static sites/API-only repos apply proportionately. No automatic enforcement claim until verified.