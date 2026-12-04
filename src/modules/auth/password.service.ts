import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import type { Env } from '../../config/env.validation';

/** bcrypt, cost 12 by default (NFR-04). */
@Injectable()
export class PasswordService {
  private readonly cost: number;
  /** Compared against when the user does not exist, so timing does not leak it. */
  private readonly dummyHash: string;

  constructor(config: ConfigService<Env, true>) {
    this.cost = config.get('BCRYPT_COST', { infer: true });
    this.dummyHash = bcrypt.hashSync('not-a-real-password', this.cost);
  }

  hash(plain: string): Promise<string> {
    return bcrypt.hash(plain, this.cost);
  }

  verify(plain: string, hash: string | null | undefined): Promise<boolean> {
    return bcrypt.compare(plain, hash ?? this.dummyHash).then((ok) => ok && !!hash);
  }

  /** Minimum policy for admin passwords (not in BRD; see docs/auth.md). */
  static isStrongEnough(plain: string): boolean {
    return (
      plain.length >= 10 && /[a-z]/.test(plain) && /[A-Z]/.test(plain) && /\d/.test(plain)
    );
  }
}
