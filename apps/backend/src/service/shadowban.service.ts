import { Injectable, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlayerProfile } from '../domain/player-profile.entity';

// In-memory set of shadowbanned usernames, read on every consensus calculation
// (vote summaries, best transcription, irrelevance flags, golden counts, stats),
// so it must be cheap. Reloaded from player_profiles on boot and after each
// ban or unban.
@Injectable()
export class ShadowbanService implements OnModuleInit {
  private bannedSet = new Set<string>();

  constructor(@InjectRepository(PlayerProfile) private readonly profiles: Repository<PlayerProfile>) {}

  async onModuleInit(): Promise<void> {
    await this.reload();
  }

  async reload(): Promise<void> {
    const rows = await this.profiles.find({ where: { shadowbanned: true }, select: ['username'] });
    this.bannedSet = new Set(rows.map((r) => r.username));
  }

  isBanned(username: string): boolean {
    return this.bannedSet.has(username);
  }

  usernames(): string[] {
    return [...this.bannedSet];
  }

  // SQL predicate leaving shadowbanned votes out, for query builders whose vote
  // alias is `alias`. Always valid, even when nobody is banned.
  sqlExclusion(alias = 'v'): [string, Record<string, unknown>] {
    if (this.bannedSet.size === 0) return ['1 = 1', {}];
    return [`${alias}.username NOT IN (:...shadowbanned)`, { shadowbanned: this.usernames() }];
  }
}
