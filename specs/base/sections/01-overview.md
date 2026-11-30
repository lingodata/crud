---
spec: base
section: "1"
title: Overview
reviewed: 2026-11-30
---

# 1. Overview

The **CRUD API Base Specification** establishes a foundation for APIs that manage Resources through Create, Retrieve, Update and Delete operations. It defines operations, rules and a universal architecture independent of the protocol and of the data source.

The Base Specification is part of the **LingoData** family of specifications for data interoperability. It is derived into protocol specifications, such as HTTP and MCP, and complemented by optional extensions, such as asynchronous operations, Resource metadata and relationships. Within the family, Resources are represented in [ECSON](https://github.com/lingodata/ecson) and searched with [UnQuery](https://github.com/lingodata/unquery).

This specification consolidates rules and conventions from existing standards, common enterprise patterns and public APIs, while introducing some opinionated conventions to create a single source of truth (see section 5).

Although this document follows the IETF style, it is not an Internet Standards Track document (RFC), and it is not affiliated with any standards organization yet, including IETF, IANA, WHATWG, IEEE or ISO.

## 1.1 Conventions

The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "NOT RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in BCP 14 ([RFC 2119](https://www.rfc-editor.org/rfc/rfc2119), [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174)) when, and only when, they appear in all capitals, as shown here.

Normative rules are identified by a code (for example `ID_KEY`). Notes, examples and rationales are informative.

## 1.2 Versioning

```yaml rule
code: SPEC_SEMVER
requirement: MUST
text: >
  This specification and every extension and protocol specification
  derived from it MUST be versioned independently, following
  [Semantic Versioning 2.0.0](https://semver.org/).
```

```yaml rule
code: SPEC_BASE_RANGE
requirement: MUST
text: >
  Every extension and protocol specification MUST declare the range of
  Base Specification versions it supports, as a SemVer range (for
  example `^0.2.0`).
```

:::note
While a specification is in a `0.x` version, any release may contain incompatible changes, as allowed by Semantic Versioning. Version `1.0.0` is reserved for when the reference implementation and the conformance test suite validate the specification.
:::
