import { BadRequestException, Body, Controller, Get, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { RankingService } from '../service/ranking.service';
import { ApiKeyGuard } from './api-key.guard';

// Deliberately no alias field: aliases are assigned, never chosen, so nobody
// can put their real name (or anything else personal) in a ranking.
class PreferencesDto {
  @IsString() @IsNotEmpty() @MaxLength(100) username: string;
  @IsOptional() @IsBoolean() gamificationEnabled?: boolean;
  @IsOptional() @IsBoolean() hiddenFromRanking?: boolean;
}

class ShadowbanDto {
  @IsString() @IsNotEmpty() @MaxLength(100) alias: string;
  @IsBoolean() banned: boolean;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}

@Controller('ranking')
export class RankingController {
  constructor(private readonly service: RankingService) {}

  // Public: aliases, levels, points and ranks only. `username` is the caller's
  // own browser UUID and only decides which row is marked as theirs.
  @Get()
  async view(@Query('username') username = '') {
    return this.service.view(username);
  }

  @Get('preferences')
  async preferences(@Query('username') username = '') {
    return this.service.preferences(username);
  }

  @Post('preferences')
  @HttpCode(200)
  async setPreferences(@Body() dto: PreferencesDto) {
    return this.service.setPreferences(dto.username, {
      gamificationEnabled: dto.gamificationEnabled,
      hiddenFromRanking: dto.hiddenFromRanking,
    });
  }

  // Admin: agreement with other players, likeliest random voters first.
  @UseGuards(ApiKeyGuard)
  @Get('admin/quality')
  async quality() {
    return this.service.quality();
  }

  @UseGuards(ApiKeyGuard)
  @Post('admin/shadowban')
  @HttpCode(200)
  async shadowban(@Body() dto: ShadowbanDto) {
    if (!dto.alias.trim()) throw new BadRequestException('alias required');
    await this.service.setShadowban(dto.alias, dto.banned, dto.reason ?? null);
    return { ok: true };
  }
}
