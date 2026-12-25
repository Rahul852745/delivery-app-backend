import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { config } from './config.js';
import { schema } from './schema.js';
import { seedAdmin } from './admin-auth.js';
import { seedDemo } from './seed-demo.js';
import { seed, seedPacking } from './seed.js';

export type Query = <T = any>(sql: string, params?: unknown[]) => Promise<T[]>;

@Injectable()
export class Db implements OnModuleInit, OnModuleDestroy {
  private lite?: PGlite;
  private pool?: pg.Pool;

  async onModuleInit() {
    if (config.databaseUrl) this.pool = new pg.Pool({ connectionString: config.databaseUrl });
    else this.lite = new PGlite(config.dataDir);
    for (const statement of schema.split(';')) {
      if (statement.trim()) await this.query(statement);
    }
    await this.tx(seed);
    await this.tx(seedAdmin);
    if (config.demo) {
      await this.tx(seedDemo);
      await this.tx(seedPacking);
    }
  }

  async onModuleDestroy() {
    await this.pool?.end();
    await this.lite?.close();
  }

  query: Query = async (sql, params = []) => {
    const result = this.pool ? await this.pool.query(sql, params) : await this.lite!.query(sql, params);
    return result.rows as any[];
  };

  /** Runs `work` in one transaction. Inside it, use only the query function it is given. */
  async tx<T>(work: (query: Query) => Promise<T>): Promise<T> {
    if (this.lite) {
      return this.lite.transaction((t) =>
        work(async (sql, params = []) => (await t.query(sql, params)).rows as any[]),
      ) as Promise<T>;
    }
    const client = await this.pool!.connect();
    try {
      await client.query('BEGIN');
      const value = await work(async (sql, params = []) => (await client.query(sql, params)).rows as any[]);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}
