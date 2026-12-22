// Copyright 2026 Anthropic PBC
// SPDX-License-Identifier: Apache-2.0

//! One function for each form of clause.

use std::io::{self, Errno};

pub fn halves(n: u8) -> (u8, u8)
    requires small { n < 100 }
    ensures sum { result.0 + result.1 ≡ n }
    ensures ordered { result.0 ≤ result.1 }
{
    (n / 2, n - n / 2)
}

pub fn below(value: u8) -> u8
    ghost limit: { ℕ }
    requires { value < limit }
    ensures { result < limit }
{
    value
}

pub fn small() -> u8
    ensures { result < 5 }
{
    let (low, _) = halves(6);
    below(low)
}

pub fn wait(forever: bool)
    total_if { forever ≡ false }
    panics_only_if { ⊥ }
{
    while forever {}
}

pub fn checked(n: u8) -> u8
    panics_only_if { n ≡ 0 }
{
    assert!(n != 0);
    n - 1
}

pub async fn bump(n: &mut u8)
    requires { n.old < 255 }
    ensures { n.new ≡ n.old + 1 }
    canceled { n.new ≡ n.old }
{
    *n += 1;
}

pub fn greet() -> Result<usize, Errno>
    requires io { io.old ≡ [] }
    always io { specs.Own (λ calls. length calls ≤ 1) io.log }
    ensures io { length io.new ≡ 1 }
{
    io::write(1, b"hi")
}

pub unsafe fn keep(place: *mut u8, size: usize)
    requires* { specs.bytes_at place size }
    ensures* { specs.bytes_at place size }
{}

pub fn quiet(n: u8) -> u8
    ensures { result ≡ n }
    spec { λ run. limited_to (λ _ _. no_effects) this-clauses run }
{
    n
}

pub fn in_a_closure() -> u8
    ensures { result ≡ 2 }
{
    let next = |n: u8| -> u8
        requires { n < 9 }
        ensures { result ≡ n + 1 }
    { n + 1 };
    next(1)
}
