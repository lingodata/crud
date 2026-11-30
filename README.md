# CRUD API

Especificações da **CRUD API**, parte da família **LingoData** de especificações abertas para interoperabilidade de dados: um protocolo único para criar, ler, atualizar e apagar dados em qualquer fonte, sobre HTTP e MCP, usando [ECSON](https://github.com/lingodata/ecson) para os valores, [UnQuery](https://github.com/lingodata/unquery) para os filtros e [ESType](https://github.com/lingodata/estype) para os tipos nos schemas.

Site: https://lingodata.3gr.am

## Specs

Cada spec fica em `specs/<nome>/` (Markdown + YAML, um arquivo por seção em `sections/`, metadados em `spec.yaml`). É a fonte da verdade; o site é gerado a partir daqui.

- `base/`: CRUD API Base, o modelo de dados, as operações e as regras gerais.
- Extensões:
  - `async/`: operações assíncronas.
  - `metadata/`: metadados de Collections e Resources.
  - `relationships/`: relacionamentos entre Resources.
  - `schema/`: schemas das Collections (JSON Schema com o vocabulário ESType).
  - `views/`: Views, consultas guardadas com parâmetros.
- Protocolos:
  - `http/`: a CRUD API sobre HTTP.
  - `mcp/`: a CRUD API sobre o Model Context Protocol.

Formato das regras: blocos ` ```yaml rule ` com `code`, `requirement` (palavras da RFC 2119 e da RFC 8174) e `text`.

## Licença

Apache 2.0. Copyright 2026 Gustavo Gondim. Veja [LICENSE](LICENSE).
