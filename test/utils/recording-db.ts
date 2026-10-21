import {
  CompiledQuery,
  DatabaseConnection,
  Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  QueryResult,
} from 'kysely';
import { Database } from '../../src/database/types';

/**
 * Kysely de verdad (compilador de Postgres) pero sin base: guarda cada query
 * compilada y contesta con las filas que devuelva `respond`. Sirve para
 * probar QUÉ SQL arma un servicio (qué columna suma, qué filtra) sin
 * levantar Postgres — a diferencia de los mocks encadenados, acá el SQL
 * que se ve es el mismo que llegaría a la base.
 */
export function createRecordingDb(respond: (query: CompiledQuery) => unknown[] = () => []) {
  const queries: CompiledQuery[] = [];
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      queries.push(query);
      return { rows: respond(query) as R[] };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('streamQuery no está soportado en el recording db.');
    },
  };
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection;
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  };
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { db, queries };
}

/** SQL en una sola línea, para comparar sin depender de la indentación de los templates. */
export function flatSql(query: CompiledQuery): string {
  return query.sql.replace(/\s+/g, ' ').trim();
}

/** Columna → valor de un `update ... set "col" = $n, ... where` compilado. */
export function updatedValues(query: CompiledQuery): Record<string, unknown> {
  const assignments = / set (.*?) where /.exec(flatSql(query))?.[1] ?? '';
  const values: Record<string, unknown> = {};
  for (const [, column, index] of assignments.matchAll(/"(\w+)" = \$(\d+)/g)) {
    values[column] = query.parameters[Number(index) - 1];
  }
  return values;
}

/** `total_amount` suelto (no el sufijo de `subtotal_amount`). */
export const TOTAL_AMOUNT_COLUMN = /(?<!sub)total_amount/;
