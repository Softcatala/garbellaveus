import { Column, Entity, PrimaryColumn } from 'typeorm';

// One row per anonymous browser UUID that has voted. The alias is assigned at
// random from the Catalan name lists (service/player-names.ts) and stored, so it
// is never derived from — and cannot be traced back to — the UUID itself.
// UUIDs linked through a confirmed email count as one player; that player shows
// the alias of its oldest profile.
@Entity('player_profiles')
export class PlayerProfile {
  @PrimaryColumn()
  username: string;

  @Column({ unique: true })
  alias: string;

  @Column({ name: 'created_at' })
  createdAt: string;

  // The player asked not to appear in public rankings. They still see their own position.
  @Column({ name: 'hidden_from_ranking', default: false })
  hiddenFromRanking: boolean;

  // The player turned rankings, levels and progress off entirely: the site
  // shows none of it to them (and reminder emails must not either).
  @Column({ name: 'gamification_disabled', default: false })
  gamificationDisabled: boolean;

  // Set by an admin after the agreement check flags a player as voting at
  // random. Their votes stop counting towards any consensus and they vanish from
  // public rankings, but their own view looks unchanged.
  @Column({ default: false })
  shadowbanned: boolean;

  @Column({ name: 'shadowbanned_at', type: 'varchar', nullable: true })
  shadowbannedAt: string | null;

  @Column({ name: 'shadowban_reason', type: 'varchar', nullable: true })
  shadowbanReason: string | null;
}
