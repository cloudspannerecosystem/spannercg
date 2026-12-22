# Verilog and SystemVerilog fixtures

- [verilog-ethernet/rtl](https://github.com/alexforencich/verilog-ethernet/tree/77320a9471d19c7dd383914bc049e02d9f4f1ffb/rtl)
  supplies `ssio_ddr_out.v`, `oddr.v`, `axis_eth_fcs.v` and the module declaration
  from `lfsr.v` (lines 1–56 and the closing `endmodule`). All retain the MIT notice.
- [chipsalliance/sv-tests](https://github.com/chipsalliance/sv-tests/tree/f0c58e94b3ff0091b16d5941c4c6c06f295e136b/tests)
  supplies the examples in `sv-tests/`. Each original lives under
  `tests/chapter-N/`, where N is the number before the first dot in its filename.
  `7.2.1--basic-packed.sv` is chapter 7's `structures/packed/basic.sv`.
  The ISC notices and [license](sv-tests/LICENSE) are included. Only trailing
  whitespace and blank lines at the end of files were trimmed.
- [lowRISC/ibex](https://github.com/lowRISC/ibex/tree/b7dbf47a631d6b6485e3a06a8183d33dfc26c5d7/vendor/lowrisc_ip/dv/sv)
  supplies the package excerpts in `ibex/` from `csr_utils/csr_utils_pkg.sv`
  and `mem_bkdr_util/mem_bkdr_util_pkg.sv`. These retain the first ten lines
  and the closing `endpackage`. The same revision supplies
  [two instance sites](https://github.com/lowRISC/ibex/blob/b7dbf47a631d6b6485e3a06a8183d33dfc26c5d7/dv/riscv_compliance/rtl/ibex_riscv_compliance.sv#L152-L160)
  with the original module header, and the
  [module and package function](https://github.com/lowRISC/ibex/tree/b7dbf47a631d6b6485e3a06a8183d33dfc26c5d7/vendor/lowrisc_ip/ip/prim/rtl)
  sharing their name. Only the relevant function remains in the package.
  The [prim_esc_sender.sv excerpt](https://github.com/lowRISC/ibex/blob/b7dbf47a631d6b6485e3a06a8183d33dfc26c5d7/vendor/lowrisc_ip/ip/prim/rtl/prim_esc_sender.sv)
  retains lines 1–3, 22–43, 49–59 and 272–276 to reproduce recovery around an assertion macro.
  The [I-cache memory agent](https://github.com/lowRISC/ibex/tree/b7dbf47a631d6b6485e3a06a8183d33dfc26c5d7/dv/uvm/icache/dv/ibex_icache_mem_agent)
  supplies an interface instantiating another interface. The excerpts retain
  lines 1–17, 40–41 and 74 of `ibex_icache_mem_if.sv` and lines 1–4, 13–24
  and 44 of `ibex_icache_mem_protocol_checker.sv`.
  [core_ibex_fcov_bind.sv](https://github.com/lowRISC/ibex/blob/b7dbf47a631d6b6485e3a06a8183d33dfc26c5d7/dv/uvm/core_ibex/fcov/core_ibex_fcov_bind.sv)
  contains two bind directives and is included unchanged.
  See [LICENSE](ibex/LICENSE) and [NOTICE](ibex/NOTICE).

The examples are parsed independently. Several intentionally use the same top
module name. No simulator, preprocessor or vendor library is required.
