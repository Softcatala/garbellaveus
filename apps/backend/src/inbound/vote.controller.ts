import { Controller, Header, Post, Delete, Get, Body, Query, Param, UseGuards, Headers } from '@nestjs/common';
import { VoteService } from '../service/vote.service';
import { ApiKeyGuard, requireApiKeyForPipelineIdentity } from './api-key.guard';
import { IsString, IsNotEmpty, IsNumber, IsOptional, IsIn, MaxLength } from 'class-validator';
import { Type } from 'class-transformer';

class CastVoteDto {
  @IsString() @IsNotEmpty() @MaxLength(64) clipId: string;
  @IsString() @IsIn(['transcription', 'dialect', 'gender', 'relevance']) dimension: string;
  @IsOptional() @IsString() @MaxLength(64) targetId?: string;
  @IsString() @IsNotEmpty() @MaxLength(64) username: string;
  @IsNumber() @Type(() => Number) @IsIn([1, -1]) value: number;
}

@Controller('votes')
export class VoteController {
  constructor(private readonly service: VoteService) {}

  @Post()
  async cast(@Body() dto: CastVoteDto, @Headers('x-api-key') apiKey?: string) {
    requireApiKeyForPipelineIdentity(dto.username, apiKey);
    return this.service.cast(dto);
  }

  @UseGuards(ApiKeyGuard)
  @Delete()
  async removeByUser(@Query('username') username: string) {
    if (!username) return { removed: 0 };
    await this.service.removeByUser(username);
    return { ok: true };
  }

  @Get('clip/:clipId')
  async summaryForClip(@Param('clipId') clipId: string) {
    return this.service.summaryForClip(clipId);
  }

  @Get('clip/:clipId/user/:username')
  async userVotes(@Param('clipId') clipId: string, @Param('username') username: string) {
    return this.service.userVotesForClip(clipId, username);
  }

  @Get('stats')
  @Header('Cache-Control', 'public, max-age=30')
  async stats() {
    return this.service.stats();
  }
}
