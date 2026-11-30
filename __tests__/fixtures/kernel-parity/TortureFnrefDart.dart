// Copyright 2026 Google LLC
//
// Use of this source code is governed by an MIT-style
// license that can be found in the LICENSE file or at
// https://opensource.org/licenses/MIT.

void assigned() {}
void listed() {}
void mapped() {}
void selfStore() {}
class H {
  var cb;
  void wire(dynamic selfStore) {
    this.cb = assigned;
    cb = selfStore;
  }
}
final tableTop = [listed];
final mapTop = {'k': mapped};
void aliased() {}
final aliasTop = aliased;
class K {
  static final aliasStatic = aliased;
}
void onlyNamed() {}
void otherFn() {}
void positional() {}
void taker() {
  reg(cb: onlyNamed);
  reg2(handler: otherFn, plain: 1);
  reg3(positional);
}
