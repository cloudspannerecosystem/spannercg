// Copyright lowRISC contributors.
// Licensed under the Apache License, Version 2.0, see LICENSE for details.
// SPDX-License-Identifier: Apache-2.0

interface ibex_icache_mem_if (input clk,
                              input rst_n);

  // Requests
  logic        req;
  logic        gnt;
  logic [31:0] addr;

  // Response
  logic        rvalid;
  logic [31:0] rdata;
  logic        err;

  // Interface with SVA assertions
  ibex_icache_mem_protocol_checker checker_i (.*);
endinterface
