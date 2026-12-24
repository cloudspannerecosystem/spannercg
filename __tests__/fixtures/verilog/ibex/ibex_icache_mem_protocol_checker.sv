// Copyright lowRISC contributors.
// Licensed under the Apache License, Version 2.0, see LICENSE for details.
// SPDX-License-Identifier: Apache-2.0

interface ibex_icache_mem_protocol_checker (
  input        clk,
  input        rst_n,

  input        req,
  input        gnt,
  input [31:0] addr,

  input        rvalid,
  input [31:0] rdata,
  input        err
);
endinterface
