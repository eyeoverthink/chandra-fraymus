import { Controller, Get, Query } from '@nestjs/common';
@Controller('patients')
export class PatientsController {
  constructor(private readonly ds: any) {}
  @Get('search')
  search(@Query('name') name: string) { return this.ds.query(`SELECT * FROM patients WHERE name = '${name}'`); }
}
