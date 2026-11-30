---
spec: base
section: "5"
title: Origins and references
reviewed: 2026-11-30
---

# 5. Origins and references

## 5.1 Origins

This specification grew out of years of building CRUD APIs over different data sources. Its rules consolidate patterns from:

- **Existing standards**: [HTTP semantics](https://www.rfc-editor.org/rfc/rfc9110), the [`Prefer` header](https://www.rfc-editor.org/rfc/rfc7240), [JSON Patch](https://www.rfc-editor.org/rfc/rfc6902), [Web Linking](https://www.rfc-editor.org/rfc/rfc8288) and [UUIDs](https://www.rfc-editor.org/rfc/rfc9562) (see 5.2).
- **API conventions**: [JSON:API](https://jsonapi.org/format/), [OData](https://www.odata.org/documentation/) and the [REST architectural style](https://ics.uci.edu/~fielding/pubs/dissertation/rest_arch_style.htm).
- **Public APIs**: [Salesforce](https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/intro_rest.htm), [GitHub](https://docs.github.com/en/rest), [Notion](https://developers.notion.com/reference/intro) and [WordPress](https://developer.wordpress.org/rest-api/), whose parameters, endpoint structures and response conventions informed the operations and parameters.
- **Data formats**: [MongoDB Extended JSON](https://www.mongodb.com/docs/manual/reference/mongodb-extended-json/) and [Meteor EJSON](https://docs.meteor.com/api/ejson.html), whose limitations led to [ECSON](https://github.com/lingodata/ecson).

## 5.2 Normative references

- [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119) and [RFC 8174](https://www.rfc-editor.org/rfc/rfc8174): requirement level key words (BCP 14)
- [RFC 4648](https://www.rfc-editor.org/rfc/rfc4648): The Base16, Base32, and Base64 Data Encodings
- [RFC 6902](https://www.rfc-editor.org/rfc/rfc6902): JavaScript Object Notation (JSON) Patch
- [RFC 7396](https://www.rfc-editor.org/rfc/rfc7396): JSON Merge Patch
- [RFC 8259](https://www.rfc-editor.org/rfc/rfc8259): The JavaScript Object Notation (JSON) Data Interchange Format
- [RFC 9562](https://www.rfc-editor.org/rfc/rfc9562): Universally Unique IDentifiers (UUIDs)
- [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457): Problem Details for HTTP APIs
- [Semantic Versioning 2.0.0](https://semver.org/)
- [node-semver ranges](https://github.com/npm/node-semver#ranges): version range syntax used in specification negotiation
- [ECSON](https://github.com/lingodata/ecson): ECMAScript Object Notation (LingoData)
- [UnQuery](https://github.com/lingodata/unquery): Universal Query String Filter Specification (LingoData)

## 5.3 Informative references

- [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110): HTTP Semantics
- [RFC 5789](https://www.rfc-editor.org/rfc/rfc5789): PATCH Method for HTTP
- [RFC 7240](https://www.rfc-editor.org/rfc/rfc7240): Prefer Header for HTTP
- [RFC 8288](https://www.rfc-editor.org/rfc/rfc8288): Web Linking
- [JSON:API](https://jsonapi.org/format/)
- [OData](https://www.odata.org/documentation/)
- [MongoDB Extended JSON](https://www.mongodb.com/docs/manual/reference/mongodb-extended-json/)
- [Meteor EJSON](https://docs.meteor.com/api/ejson.html)
- [JSON5](https://spec.json5.org/)

## 5.4 References used by the extensions

| Reference | Used by |
|---|---|
| [Standard Webhooks](https://www.standardwebhooks.com/) | Asynchronous operations: signing and delivery of callbacks |
| [RFC 3986](https://www.rfc-editor.org/rfc/rfc3986): URI Generic Syntax | Relationships: URI references (through ECSON `$rel`) |
| [RFC 8288](https://www.rfc-editor.org/rfc/rfc8288): Web Linking | Relationships: Link header references (through ECSON `$rel`) |
| [RFC 9264](https://www.rfc-editor.org/rfc/rfc9264): Linkset | Relationships: link objects (through ECSON `$rel`) |
| [IANA Link Relations](https://www.iana.org/assignments/link-relations/link-relations.xhtml) | Relationships: registered relation types |
| [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785): JSON Canonicalization Scheme (JCS) | Metadata: content hash (through ECSON canonical mode) |

:::note
Protocol-specific references (HTTP status codes and headers, JSON-RPC and MCP) belong to each Protocol specification.
:::
